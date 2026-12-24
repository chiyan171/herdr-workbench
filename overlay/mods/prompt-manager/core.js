// Pure, zero-dependency Prompt Manager core engine.
// Runs identically in Herdr QuickJS and Node.js property tests.

export const DEFAULT_CATEGORIES = [
  { id: "alignment", label: "对齐与提问升级", description: "动手前复述对齐、跨行补齐行话、问题变深、去黑话与交接" },
  { id: "architecture", label: "原型、重构与架构", description: "100x 性能重写、无损瘦身、多原型并行、骨架选型与代码考古" },
  { id: "debug-review", label: "排障、测试与审阅", description: "历史 Bug 转属性测试、三件铁证修 Bug、实锤 Code Review" },
  { id: "governance", label: "工程治理与去噪", description: "Agent 文档瘦身消融、重复坑焊进硬检查、清理临时变通" },
  { id: "writing", label: "文档写作与方案攻防", description: "去 AI 味、唱反调条款、方案瘦身并揪出逻辑漏洞" },
  { id: "general", label: "通用场景", description: "日常高频指令与未归类 Prompt" },
];

const RE_PRINCIPLE_ID = /^M-\d+/i;
const RE_CJK = /[\u4e00-\u9fa5]/;
const RE_WS = /\s+/g;
const HAS_OWN = Object.prototype.hasOwnProperty;

// Fast O(N) 1:1 code-unit-preserving search normalizer (lowercase ASCII, full-width -> half-width, smart quotes -> straight).
export function normalizeSearchText(str) {
  const s = String(str ?? "");
  const n = s.length;
  if (n === 0) return "";
  let out = "";
  let last = 0;
  for (let i = 0; i < n; i++) {
    let c = s.charCodeAt(i);
    let rep = 0;
    if (c >= 65 && c <= 90) {
      rep = c + 32;
    } else if (c >= 0xFF01 && c <= 0xFF5E) {
      c -= 0xFEE0;
      rep = (c >= 65 && c <= 90) ? (c + 32) : c;
    } else if (c === 0x3000) {
      rep = 32;
    } else if (c === 0x201C || c === 0x201D) {
      rep = 34;
    } else if (c === 0x2018 || c === 0x2019) {
      rep = 39;
    }
    if (rep !== 0) {
      if (i > last) out += s.slice(last, i);
      out += String.fromCharCode(rep);
      last = i + 1;
    }
  }
  return last === 0 ? s : (last < n ? out + s.slice(last) : out);
}

export function tokenizeSearchQuery(query) {
  const rawQ = normalizeSearchText(query).trim();
  if (!rawQ) return null;
  const parts = rawQ.split(/\s+/);
  if (parts.length === 1) return parts;
  const tokens = [];
  for (let i = 0; i < parts.length; i++) {
    const pt = parts[i];
    if (pt && tokens.indexOf(pt) === -1) tokens.push(pt);
  }
  return tokens.length ? tokens : null;
}

export function findPromptMatchSnippet(item, query) {
  if (!item) return null;
  const tokens = tokenizeSearchQuery(query);
  if (!tokens) return null;
  const titleNorm = normalizeSearchText(item.title || "");
  let targetTok = "";
  for (let i = 0; i < tokens.length; i++) {
    if (titleNorm.indexOf(tokens[i]) === -1) { targetTok = tokens[i]; break; }
  }
  if (!targetTok) return null;

  const candidates = [
    { field: "正文", text: item.prompt },
  ];
  const vars = item.variants;
  if (Array.isArray(vars)) {
    for (let i = 0; i < vars.length; i++) {
      const v = vars[i];
      if (!v) continue;
      if (v.text) candidates.push({ field: v.label || `变体 ${i + 1}`, text: v.text });
      if (v.label) candidates.push({ field: "变体", text: v.label });
    }
  }
  candidates.push(
    { field: "适用时机", text: item.when_to_use },
    { field: "何时勿用", text: item.dont_use_when },
    { field: "反模式", text: item.anti_pattern },
    { field: "备注", text: item.notes },
    { field: "来源", text: item.source },
    { field: "标签", text: Array.isArray(item.tags) && item.tags.length ? item.tags.join(", ") : "" },
    { field: "分类", text: item._catLabel || item.category },
    { field: "ID", text: item.id },
  );

  for (let i = 0; i < candidates.length; i++) {
    const raw = String(candidates[i].text ?? "");
    if (!raw) continue;
    const idx = normalizeSearchText(raw).indexOf(targetTok);
    if (idx === -1) continue;
    const start = Math.max(0, idx - 22);
    const end = Math.min(raw.length, idx + targetTok.length + 68);
    const body = raw.slice(start, end).replace(RE_WS, " ").trim();
    const prefix = start > 0 ? "…" : "";
    const suffix = end < raw.length ? "…" : "";
    return { field: candidates[i].field, text: `${prefix}${body}${suffix}` };
  }
  return null;
}

const cmpStr = (a, b) => {
  const as = String(a ?? ""), bs = String(b ?? "");
  const al = as.toLowerCase(), bl = bs.toLowerCase();
  if (al < bl) return -1;
  if (al > bl) return 1;
  return as < bs ? -1 : as > bs ? 1 : 0;
};

const cmpIdLower = (a, b) => {
  if (a._idLower < b._idLower) return -1;
  if (a._idLower > b._idLower) return 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

function sortComparator(sortBy) {
  if (sortBy === "recent_used") {
    return (a, b) => (b.last_used_at - a.last_used_at) || (b.use_count - a.use_count) || (Number(b.pinned) - Number(a.pinned)) || cmpIdLower(a, b);
  }
  if (sortBy === "used") {
    return (a, b) => (b.use_count - a.use_count) || (b.last_used_at - a.last_used_at) || (Number(b.pinned) - Number(a.pinned)) || cmpIdLower(a, b);
  }
  if (sortBy === "recent") {
    return (a, b) => (b._updatedTs - a._updatedTs) || (b.last_used_at - a.last_used_at) || cmpIdLower(b, a);
  }
  return (a, b) => (Number(b.pinned) - Number(a.pinned)) || (b.use_count - a.use_count) || (b._updatedTs - a._updatedTs) || cmpIdLower(a, b);
}

function parseUpdatedTs(s) {
  if (!s) return 0;
  if (s.length === 10 && s.charCodeAt(4) === 45 && s.charCodeAt(7) === 45) {
    const y = (s.charCodeAt(0) - 48) * 1000 + (s.charCodeAt(1) - 48) * 100 + (s.charCodeAt(2) - 48) * 10 + (s.charCodeAt(3) - 48);
    const m = (s.charCodeAt(5) - 48) * 10 + (s.charCodeAt(6) - 48);
    const d = (s.charCodeAt(8) - 48) * 10 + (s.charCodeAt(9) - 48);
    if (y >= 0 && y <= 9999 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      const ts = Date.UTC(y, m - 1, d);
      const dt = new Date(ts);
      if (dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d) return ts;
    }
  }
  return Date.parse(s) || 0;
}

export function todayIso(now = Date.now()) {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function slugifyCategoryId(label, existingIds = new Set()) {
  const raw = String(label ?? "").trim().toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  let base = raw || "scene";
  let id = base;
  let n = 2;
  while (existingIds.has(id) || id === "__ALL__") {
    id = `${base}-${n++}`;
  }
  return id;
}

function lookupTemplateValue(values, key) {
  if (key === "__proto__" || key === "constructor" || key === "prototype") return "";
  if (!HAS_OWN.call(values, key)) return "";
  const raw = values[key];
  if (raw == null) return "";
  const t = typeof raw;
  if (t !== "string" && t !== "number" && t !== "boolean") return "";
  return String(raw).trim();
}

function validBraceKey(src, start, end) {
  const nb = src.indexOf("{", start);
  if (nb !== -1 && nb < end) return "";
  const ncb = src.indexOf("}", start);
  if (ncb !== -1 && ncb < end) return "";
  const nl = src.indexOf("\n", start);
  if (nl !== -1 && nl < end) return "";
  const inner = src.slice(start, end).trim();
  return inner.length > 0 && inner.length <= 40 ? inner : "";
}

function validBracketKey(src, start, end) {
  const nk = src.indexOf("【", start);
  if (nk !== -1 && nk < end) return "";
  const nl = src.indexOf("\n", start);
  if (nl !== -1 && nl < end) return "";
  const inner = src.slice(start, end).trim();
  return inner.length > 0 && inner.length <= 40 ? inner : "";
}

// Extract unique placeholder variable names from {{var}} and 【var】 in first-appearance order.
// Strictly O(N) even on adversarial nested/unclosed delimiters.
export function extractVariables(text) {
  const src = String(text ?? "");
  if (!src) return [];
  let nextB = src.indexOf("{{");
  let nextK = src.indexOf("【");
  if (nextB === -1 && nextK === -1) return [];

  const out = [];
  const seen = new Set();
  let closeB = -2;
  let closeK = -2;

  while (nextB !== -1 || nextK !== -1) {
    const isBrace = nextB !== -1 && (nextK === -1 || nextB < nextK);
    if (isBrace) {
      const i = nextB;
      if (closeB !== -1 && closeB < i + 2) {
        closeB = src.indexOf("}}", i + 2);
      }
      if (closeB === -1) {
        nextB = -1;
        continue;
      }
      const key = closeB > i + 2 ? validBraceKey(src, i + 2, closeB) : "";
      if (key) {
        if (!seen.has(key)) {
          seen.add(key);
          out.push(key);
        }
        const after = closeB + 2;
        nextB = src.indexOf("{{", after);
        if (nextK !== -1 && nextK < after) nextK = src.indexOf("【", after);
      } else {
        nextB = src.indexOf("{{", i + 1);
      }
    } else {
      const i = nextK;
      if (closeK !== -1 && closeK < i + 1) {
        closeK = src.indexOf("】", i + 1);
      }
      if (closeK === -1) {
        nextK = -1;
        continue;
      }
      const key = closeK > i + 1 ? validBracketKey(src, i + 1, closeK) : "";
      if (key) {
        if (!seen.has(key)) {
          seen.add(key);
          out.push(key);
        }
        const after = closeK + 1;
        nextK = src.indexOf("【", after);
        if (nextB !== -1 && nextB < after) nextB = src.indexOf("{{", after);
      } else {
        nextK = src.indexOf("【", i + 1);
      }
    }
  }
  return out;
}

// Plain prompt text -> Markdown that a selectable TextView shows verbatim (copyable without stray markup).
// Every ASCII punctuation is backslash-escaped (no headings/lists/rules/links/HTML/entities), leading
// indentation is dropped (no indented code blocks), lines inside a paragraph join with `\` hard breaks,
// and blank-line runs become one paragraph gap (a trailing `\` before a gap would render literally).
// Spaces are never turned into &nbsp;, so copied commands stay shell-safe.
const MD_PUNCT_RE = /[!-\/:-@\[-`{-~]/g;
export function promptBodyMarkdown(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n")
    .map((l) => l.replace(/^[ \t]+/, "").replace(/[ \t]+$/, ""));
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) {
      if (out.length && out[out.length - 1] !== "") out.push("");
      continue;
    }
    const nextHasText = i + 1 < lines.length && lines[i + 1] !== "";
    out.push(line.replace(MD_PUNCT_RE, "\\$&") + (nextHasText ? "\\" : ""));
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

// Substitute filled {{var}} / 【var】 values cleanly while keeping unfilled/malformed placeholders intact.
// Prototype-pollution safe and strictly O(N).
export function renderPromptTemplate(text, values = {}) {
  const src = String(text ?? "");
  if (!src || !values || typeof values !== "object") return src;
  let nextB = src.indexOf("{{");
  let nextK = src.indexOf("【");
  if (nextB === -1 && nextK === -1) return src;

  let out = "";
  let lastEmit = 0;
  let closeB = -2;
  let closeK = -2;

  while (nextB !== -1 || nextK !== -1) {
    const isBrace = nextB !== -1 && (nextK === -1 || nextB < nextK);
    if (isBrace) {
      const i = nextB;
      if (closeB !== -1 && closeB < i + 2) {
        closeB = src.indexOf("}}", i + 2);
      }
      if (closeB === -1) {
        nextB = -1;
        continue;
      }
      const key = closeB > i + 2 ? validBraceKey(src, i + 2, closeB) : "";
      if (key) {
        const val = lookupTemplateValue(values, key);
        const after = closeB + 2;
        if (val) {
          out += src.slice(lastEmit, i) + val;
          lastEmit = after;
        }
        nextB = src.indexOf("{{", after);
        if (nextK !== -1 && nextK < after) nextK = src.indexOf("【", after);
      } else {
        nextB = src.indexOf("{{", i + 1);
      }
    } else {
      const i = nextK;
      if (closeK !== -1 && closeK < i + 1) {
        closeK = src.indexOf("】", i + 1);
      }
      if (closeK === -1) {
        nextK = -1;
        continue;
      }
      const key = closeK > i + 1 ? validBracketKey(src, i + 1, closeK) : "";
      if (key) {
        const val = lookupTemplateValue(values, key);
        const after = closeK + 1;
        if (val) {
          out += src.slice(lastEmit, i) + val;
          lastEmit = after;
        }
        nextK = src.indexOf("【", after);
        if (nextB !== -1 && nextB < after) nextB = src.indexOf("{{", after);
      } else {
        nextK = src.indexOf("【", i + 1);
      }
    }
  }
  return lastEmit === 0 ? src : out + src.slice(lastEmit);
}

export function normalizeCategory(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id ?? "").trim();
  const label = String(raw.label ?? id).trim();
  if (!id || !label) return null;
  return {
    id,
    label,
    description: String(raw.description ?? "").trim(),
  };
}

export function normalizeVariants(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    if (!v || typeof v !== "object") continue;
    const text = String(v.text ?? "").trim();
    if (!text) continue;
    out.push({
      label: String(v.label ?? `变体 ${i + 1}`).trim() || `变体 ${i + 1}`,
      lang: v.lang === "en" || v.lang === "zh" || v.lang === "bilingual" ? v.lang : "zh",
      text,
    });
  }
  return out;
}

export function inferLang(promptText, variants = [], explicit = "") {
  if (explicit === "bilingual" || explicit === "zh" || explicit === "en") return explicit;
  const hasCjk = RE_CJK.test(String(promptText ?? ""));
  let hasEnVariant = false;
  let hasZhVariant = false;
  for (let i = 0; i < variants.length; i++) {
    const lang = variants[i].lang;
    if (lang === "en") hasEnVariant = true;
    else if (lang === "zh") hasZhVariant = true;
  }
  if ((hasCjk && hasEnVariant) || (!hasCjk && hasZhVariant)) return "bilingual";
  return hasCjk ? "zh" : "en";
}

export function normalizePrompt(raw, fallbackCategory = "general", today = null) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id ?? "").trim();
  const title = String(raw.title ?? id).trim();
  const body = String(raw.prompt ?? raw.principle ?? raw.summary ?? raw.content ?? "").trim();
  if (!id || !title) return null;
  const kind = raw.kind === "principle" || RE_PRINCIPLE_ID.test(id) ? "principle" : "prompt";
  const variants = normalizeVariants(raw.variants);
  let tags = [];
  if (Array.isArray(raw.tags) && raw.tags.length > 0) {
    if (raw.tags.length === 1) {
      const t = String(raw.tags[0] ?? "").trim();
      if (t) tags = [t];
    } else {
      const seen = new Set();
      for (let i = 0; i < raw.tags.length; i++) {
        const t = String(raw.tags[i] ?? "").trim();
        if (t && !seen.has(t)) {
          seen.add(t);
          tags.push(t);
        }
      }
    }
  }
  const archived = Boolean(raw.archived || raw.status === "archived");
  const fallbackDay = today || todayIso();
  const useCountNum = Number(raw.use_count);
  const lastUsedNum = Number(raw.last_used_at);
  return {
    id,
    kind,
    title,
    category: String(raw.category ?? fallbackCategory).trim() || fallbackCategory,
    prompt: body,
    variants,
    when_to_use: String(raw.when_to_use ?? "").trim(),
    dont_use_when: String(raw.dont_use_when ?? "").trim(),
    anti_pattern: String(raw.anti_pattern ?? "").trim(),
    notes: String(raw.notes ?? "").trim(),
    source: String(raw.source ?? "").trim(),
    tags,
    lang: inferLang(body, variants, raw.lang),
    pinned: Boolean(raw.pinned),
    archived,
    use_count: Number.isFinite(useCountNum) && useCountNum > 0 ? useCountNum : 0,
    last_used_at: Number.isFinite(lastUsedNum) ? lastUsedNum : 0,
    added_at: String(raw.added_at ?? fallbackDay).trim() || fallbackDay,
    updated_at: String(raw.updated_at ?? fallbackDay).trim() || fallbackDay,
  };
}

function parsePrefixedNum(id, prefixCodeUpper, prefixCodeLower) {
  if (!id) return 0;
  let start = 0;
  let end = id.length;
  while (start < end && id.charCodeAt(start) <= 32) start++;
  while (end > start && id.charCodeAt(end - 1) <= 32) end--;
  if (end - start < 3) return 0;
  const c0 = id.charCodeAt(start);
  if (c0 !== prefixCodeUpper && c0 !== prefixCodeLower) return 0;
  if (id.charCodeAt(start + 1) !== 45) return 0; // '-'
  let val = 0;
  for (let i = start + 2; i < end; i++) {
    const d = id.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return 0;
    val = val * 10 + d;
    if (val > Number.MAX_SAFE_INTEGER) return 0;
  }
  return val;
}

function maxNumForPrefix(items, prefix) {
  if (!Array.isArray(items) || items.length === 0) return 0;
  const upper = prefix.toUpperCase().charCodeAt(0);
  const lower = prefix.toLowerCase().charCodeAt(0);
  let max = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item.id !== "string") continue;
    const n = parsePrefixedNum(item.id, upper, lower);
    if (n > max) max = n;
  }
  return max;
}

function sanitizeCounter(val) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

export function normalizeStore(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const catMap = new Map();
  const rawCats = Array.isArray(src.categories) && src.categories.length ? src.categories : DEFAULT_CATEGORIES;
  for (let i = 0; i < rawCats.length; i++) {
    const nc = normalizeCategory(rawCats[i]);
    if (nc && !catMap.has(nc.id)) catMap.set(nc.id, nc);
  }

  const today = todayIso();
  const seenIds = new Set();
  const prompts = [];
  const rawPrompts = Array.isArray(src.prompts) ? src.prompts : [];
  let maxP = 0;
  let maxM = 0;
  for (let i = 0; i < rawPrompts.length; i++) {
    const np = normalizePrompt(rawPrompts[i], "general", today);
    if (!np || seenIds.has(np.id)) continue;
    seenIds.add(np.id);
    if (!catMap.has(np.category)) {
      catMap.set(
        np.category,
        np.category === "general"
          ? { id: "general", label: "通用场景", description: "日常高频指令与未归类 Prompt" }
          : { id: np.category, label: np.category, description: "" },
      );
    }
    const pn = parsePrefixedNum(np.id, 80, 112); // 'P'/'p'
    if (pn > maxP) maxP = pn;
    const mn = parsePrefixedNum(np.id, 77, 109); // 'M'/'m'
    if (mn > maxM) maxM = mn;
    prompts.push(np);
  }
  if (catMap.size === 0) {
    catMap.set("general", { id: "general", label: "通用场景", description: "日常高频指令与未归类 Prompt" });
  }

  const trash = [];
  const rawTrash = Array.isArray(src.trash) ? src.trash : [];
  for (let i = 0; i < rawTrash.length; i++) {
    const nt = normalizePrompt(rawTrash[i], "general", today);
    if (!nt) continue;
    const pn = parsePrefixedNum(nt.id, 80, 112);
    if (pn > maxP) maxP = pn;
    const mn = parsePrefixedNum(nt.id, 77, 109);
    if (mn > maxM) maxM = mn;
    trash.push(nt);
  }

  const nextPromptNum = Math.max(sanitizeCounter(src.nextPromptNum), maxP + 1);
  const nextPrincipleNum = Math.max(sanitizeCounter(src.nextPrincipleNum), maxM + 1);
  const revNum = Number(src.revision);
  const revision = Number.isSafeInteger(revNum) && revNum >= 0 ? revNum : 0;

  return {
    version: 1,
    revision,
    categories: [...catMap.values()],
    prompts,
    trash,
    nextPromptNum,
    nextPrincipleNum,
    updatedAt: String(src.updatedAt ?? new Date().toISOString()),
  };
}

export function nextPromptId(store, kind = "prompt") {
  const prefix = kind === "principle" ? "M" : "P";
  const prompts = Array.isArray(store?.prompts) ? store.prompts : [];
  const trash = Array.isArray(store?.trash) ? store.trash : [];
  const existing = new Set();
  for (let i = 0; i < prompts.length; i++) {
    const rawId = prompts[i]?.id;
    if (rawId != null) existing.add(String(rawId).trim().toUpperCase());
  }
  for (let i = 0; i < trash.length; i++) {
    const rawId = trash[i]?.id;
    if (rawId != null) existing.add(String(rawId).trim().toUpperCase());
  }
  const baseNext = sanitizeCounter(kind === "principle" ? store?.nextPrincipleNum : store?.nextPromptNum);
  const maxExisting = Math.max(maxNumForPrefix(prompts, prefix), maxNumForPrefix(trash, prefix));
  let num = Math.max(baseNext, maxExisting + 1);
  let id = `${prefix}-${String(num).padStart(2, "0")}`;
  while (existing.has(id.toUpperCase())) {
    num++;
    id = `${prefix}-${String(num).padStart(2, "0")}`;
  }
  return { id, nextNum: num + 1 };
}

export function preparePrompts(store) {
  const s = normalizeStore(store);
  const catLabelById = new Map();
  for (let i = 0; i < s.categories.length; i++) {
    const c = s.categories[i];
    catLabelById.set(c.id, c.label);
  }

  const len = s.prompts.length;
  const items = new Array(len);
  const active = [];
  const archived = [];
  const recent = [];
  const catCounts = new Map();
  const archivedCatCounts = new Map();
  const tagCounts = new Map();
  let total = 0, recentTotal = 0, archivedTotal = 0;

  for (let i = 0; i < len; i++) {
    const p = s.prompts[i];
    const catLabel = catLabelById.get(p.category) || p.category;
    let varText = "";
    const vars = p.variants;
    if (vars && vars.length > 0) {
      if (vars.length === 1) {
        varText = `${vars[0].label}\n${vars[0].lang}\n${vars[0].text}`;
      } else {
        const parts = new Array(vars.length);
        for (let v = 0; v < vars.length; v++) parts[v] = `${vars[v].label}\n${vars[v].lang}\n${vars[v].text}`;
        varText = parts.join("\n");
      }
    }
    const tags = p.tags;
    const tagStr = tags.length === 0 ? "" : (tags.length === 1 ? tags[0] : tags.join(" "));
    const kindAlias = p.kind === "principle" ? "principle 心法 思维心法" : "prompt 提示词";
    const langAlias = p.lang === "bilingual"
      ? "bilingual 双语 中英 english 英文 中文"
      : p.lang === "en"
        ? "en english 英文"
        : "zh chinese 中文";
    const hayParts = [
      p.id,
      p.title,
      catLabel,
      p.category !== catLabel ? p.category : "",
      p.prompt,
      varText,
      p.when_to_use,
      p.dont_use_when,
      p.anti_pattern,
      p.notes,
      p.source,
      tagStr,
      kindAlias,
      langAlias,
      p.added_at,
      p.updated_at,
    ];
    let hayRaw = "";
    for (let h = 0; h < hayParts.length; h++) {
      const part = hayParts[h];
      if (part) hayRaw = hayRaw ? `${hayRaw}\n${part}` : part;
    }
    const hay = normalizeSearchText(hayRaw);
    const updatedTs = parseUpdatedTs(p.updated_at);
    const snippetSrc = p.when_to_use || p.prompt || "";
    const snippet = snippetSrc ? snippetSrc.replace(RE_WS, " ").trim().slice(0, 110) : "";

    const item = {
      ...p,
      _catLabel: catLabel,
      _hay: hay,
      _updatedTs: updatedTs,
      _snippet: snippet,
      _idLower: p.id.toLowerCase(),
    };
    items[i] = item;

    if (item.use_count > 0 || item.last_used_at > 0) { recentTotal++; recent.push(item); }
    if (item.archived) {
      archivedTotal++;
      archived.push(item);
      archivedCatCounts.set(item.category, (archivedCatCounts.get(item.category) || 0) + 1);
    } else {
      total++;
      active.push(item);
      catCounts.set(item.category, (catCounts.get(item.category) || 0) + 1);
      for (let j = 0; j < tags.length; j++) {
        const tg = tags[j];
        tagCounts.set(tg, (tagCounts.get(tg) || 0) + 1);
      }
    }
  }

  const categoryFacets = new Array(s.categories.length);
  const archivedCategoryFacets = new Array(s.categories.length);
  for (let i = 0; i < s.categories.length; i++) {
    const c = s.categories[i];
    const activeCount = catCounts.get(c.id) || 0;
    const archivedCount = archivedCatCounts.get(c.id) || 0;
    categoryFacets[i] = {
      id: c.id,
      label: c.label,
      description: c.description || "",
      count: activeCount,
      activeCount,
      archivedCount,
    };
    archivedCategoryFacets[i] = {
      id: c.id,
      label: c.label,
      description: c.description || "",
      count: archivedCount,
      activeCount,
      archivedCount,
    };
  }

  const tagFacets = [...tagCounts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => (b.count - a.count) || cmpStr(a.tag, b.tag))
    .slice(0, 24);

  const _index = {
    itemCount: len,
    statsBase: { total, recentTotal, archivedTotal },
    categoryFacets,
    archivedCategoryFacets,
    tagFacets,
    scopes: { all: active, recent, archived },
    sorted: new Map(),
    facets: new Map(),
    bigrams: new Map(),
  };

  return { categories: s.categories, items, catLabelById, _index };
}

function getSortedScope(index, scopeKey, sortKey) {
  const sk = `${scopeKey}:${sortKey}`;
  let arr = index.sorted.get(sk);
  if (arr) return arr;
  const raw = index.scopes[scopeKey];
  arr = raw.length <= 1 ? raw.slice() : raw.slice().sort(sortComparator(sortKey));
  index.sorted.set(sk, arr);
  return arr;
}

function getFacetMaps(index, scopeKey, sortKey, base) {
  const sk = `${scopeKey}:${sortKey}`;
  let maps = index.facets.get(sk);
  if (maps) return maps;
  const byCat = new Map();
  const byTag = new Map();
  const byLang = new Map();
  for (let i = 0; i < base.length; i++) {
    const p = base[i];
    let cl = byCat.get(p.category);
    if (!cl) { cl = []; byCat.set(p.category, cl); }
    cl.push(p);
    let ll = byLang.get(p.lang);
    if (!ll) { ll = []; byLang.set(p.lang, ll); }
    ll.push(p);
    const tags = p.tags;
    for (let j = 0; j < tags.length; j++) {
      const tg = tags[j];
      let tl = byTag.get(tg);
      if (!tl) { tl = []; byTag.set(tg, tl); }
      tl.push(p);
    }
  }
  maps = { byCat, byTag, byLang };
  index.facets.set(sk, maps);
  return maps;
}

function getBigramIndex(index, poolKey) {
  let bi = index.bigrams.get(poolKey);
  if (bi) return bi;
  const items = getSortedScope(index, poolKey, "smart");
  const ascii = new Array(16384);
  const nonAscii = new Map();
  for (let idx = 0; idx < items.length; idx++) {
    const hay = items[idx]._hay;
    const hLen = hay.length;
    if (hLen < 2) continue;
    let prev = hay.charCodeAt(0);
    for (let j = 1; j < hLen; j++) {
      const cur = hay.charCodeAt(j);
      if (prev > 32 && cur > 32) {
        if (prev < 128 && cur < 128) {
          const ak = (prev << 7) | cur;
          const list = ascii[ak];
          if (!list) {
            ascii[ak] = [idx];
          } else if (list[list.length - 1] !== idx) {
            list.push(idx);
          }
        } else {
          const nk = prev * 65536 + cur;
          const list = nonAscii.get(nk);
          if (!list) {
            nonAscii.set(nk, [idx]);
          } else if (list[list.length - 1] !== idx) {
            list.push(idx);
          }
        }
      }
      prev = cur;
    }
  }
  bi = { items, ascii, nonAscii };
  index.bigrams.set(poolKey, bi);
  return bi;
}

function matchesAllTokens(hay, tokens) {
  for (let t = 0; t < tokens.length; t++) {
    if (hay.indexOf(tokens[t]) === -1) return false;
  }
  return true;
}

function hasTag(tags, tagFilter) {
  for (let i = 0; i < tags.length; i++) {
    if (tags[i] === tagFilter) return true;
  }
  return false;
}

export function applyPromptUsageBump(store, id, now = Date.now()) {
  if (!store || !Array.isArray(store.prompts) || !id) return { ok: false };
  const target = store.prompts.find((x) => x && x.id === id);
  if (!target) return { ok: false };
  const prevCount = Number(target.use_count);
  target.use_count = (Number.isFinite(prevCount) && prevCount > 0 ? Math.floor(prevCount) : 0) + 1;
  const ts = Number(now);
  target.last_used_at = Number.isFinite(ts) && ts > 0 ? Math.max(ts, Number(target.last_used_at) || 0) : Date.now();
  return { ok: true, id: target.id, use_count: target.use_count, last_used_at: target.last_used_at };
}

export function buildPromptPlan(prepared, {
  scope = "all",
  categoryId = "__ALL__",
  tagFilter = null,
  langFilter = null,
  query = "",
  sortBy = "used",
} = {}) {
  const all = prepared?.items ?? [];
  const index = prepared?._index;
  const tokens = tokenizeSearchQuery(query);

  if (index && all.length === index.itemCount) {
    const scopeKey = scope === "archived" || scope === "recent" ? scope : "all";
    const sortKey = sortBy === "smart" ? "smart" : sortBy === "recent" ? "recent" : sortBy === "recent_used" ? "recent_used" : "used";
    const scopeCategoryFacets = scopeKey === "archived" ? index.archivedCategoryFacets : index.categoryFacets;
    const hasCat = Boolean(categoryId && categoryId !== "__ALL__");
    const hasTagF = Boolean(tagFilter);
    const hasLang = Boolean(langFilter);
    const base = getSortedScope(index, scopeKey, sortKey);

    let filtered;
    if (base.length === 0) {
      filtered = [];
    } else if (!tokens && !hasCat && !hasTagF && !hasLang) {
      filtered = base.slice();
    } else {
      let source = base;
      let checkedCat = false;
      let checkedTag = false;
      let checkedLang = false;

      if ((hasCat || hasTagF || hasLang) && base.length >= 32) {
        const maps = getFacetMaps(index, scopeKey, sortKey, base);
        let best = source;
        let bestKind = 0;
        if (hasCat) {
          const cList = maps.byCat.get(categoryId);
          if (!cList) {
            return {
              items: [],
              stats: { ...index.statsBase, filteredTotal: 0 },
              categoryFacets: scopeCategoryFacets,
              tagFacets: index.tagFacets,
            };
          }
          if (cList.length < best.length) { best = cList; bestKind = 1; }
        }
        if (hasTagF) {
          const tList = maps.byTag.get(tagFilter);
          if (!tList) {
            return {
              items: [],
              stats: { ...index.statsBase, filteredTotal: 0 },
              categoryFacets: scopeCategoryFacets,
              tagFacets: index.tagFacets,
            };
          }
          if (tList.length < best.length) { best = tList; bestKind = 2; }
        }
        if (hasLang) {
          const lList = maps.byLang.get(langFilter);
          if (!lList) {
            return {
              items: [],
              stats: { ...index.statsBase, filteredTotal: 0 },
              categoryFacets: scopeCategoryFacets,
              tagFacets: index.tagFacets,
            };
          }
          if (lList.length < best.length) { best = lList; bestKind = 3; }
        }
        source = best;
        if (bestKind === 1) checkedCat = true;
        else if (bestKind === 2) checkedTag = true;
        else if (bestKind === 3) checkedLang = true;
      }

      if (!tokens && (!hasCat || checkedCat) && (!hasTagF || checkedTag) && (!hasLang || checkedLang)) {
        filtered = source.slice();
      } else {
        // Use bigram inverted index when query has >=2-char tokens and source is non-trivial.
        let usedPostings = false;
        // A single indexOf per item costs less than building all postings on first search.
        if (tokens && source.length >= 64 && (tokens.length > 1 || index.bigrams.has(scopeKey))) {
          let hasBigramToken = false;
          for (let t = 0; t < tokens.length; t++) {
            if (tokens[t].length >= 2) { hasBigramToken = true; break; }
          }
          if (hasBigramToken) {
            const poolKey = scopeKey === "archived" ? "archived" : (scopeKey === "recent" ? "recent" : "all");
            const bi = getBigramIndex(index, poolKey);
            let smallest = null;
            for (let t = 0; t < tokens.length; t++) {
              const tok = tokens[t];
              const tLen = tok.length;
              if (tLen < 2) continue;
              let prev = tok.charCodeAt(0);
              for (let j = 1; j < tLen; j++) {
                const cur = tok.charCodeAt(j);
                if (prev > 32 && cur > 32) {
                  const list = (prev < 128 && cur < 128)
                    ? bi.ascii[(prev << 7) | cur]
                    : bi.nonAscii.get(prev * 65536 + cur);
                  if (!list) {
                    return {
                      items: [],
                      stats: { ...index.statsBase, filteredTotal: 0 },
                      categoryFacets: scopeCategoryFacets,
                      tagFacets: index.tagFacets,
                    };
                  }
                  if (!smallest || list.length < smallest.length) {
                    smallest = list;
                    if (smallest.length === 1) break;
                  }
                }
                prev = cur;
              }
              if (smallest && smallest.length === 1) break;
            }
            if (smallest && smallest.length < source.length) {
              usedPostings = true;
              filtered = [];
              const poolItems = bi.items;
              for (let i = 0; i < smallest.length; i++) {
                const p = poolItems[smallest[i]];
                if (scopeKey === "recent" && !(p.use_count > 0 || p.last_used_at > 0)) continue;
                if (hasCat && p.category !== categoryId) continue;
                if (hasTagF && !hasTag(p.tags, tagFilter)) continue;
                if (hasLang && p.lang !== langFilter) continue;
                if (!matchesAllTokens(p._hay, tokens)) continue;
                filtered.push(p);
              }
              if (sortKey !== "smart" && filtered.length > 1) {
                filtered.sort(sortComparator(sortKey));
              }
            }
          }
        }

        if (!usedPostings) {
          filtered = [];
          const needCat = hasCat && !checkedCat;
          const needTag = hasTagF && !checkedTag;
          const needLang = hasLang && !checkedLang;
          for (let i = 0; i < source.length; i++) {
            const p = source[i];
            if (needCat && p.category !== categoryId) continue;
            if (needTag && !hasTag(p.tags, tagFilter)) continue;
            if (needLang && p.lang !== langFilter) continue;
            if (tokens && !matchesAllTokens(p._hay, tokens)) continue;
            filtered.push(p);
          }
        }
      }
    }

    return {
      items: filtered,
      stats: {
        ...index.statsBase,
        filteredTotal: filtered.length,
      },
      categoryFacets: scopeCategoryFacets,
      tagFacets: index.tagFacets,
    };
  }

  // Fallback for manually-constructed prepared objects without _index
  const categories = prepared?.categories ?? DEFAULT_CATEGORIES;
  let total = 0, recentTotal = 0, archivedTotal = 0;
  const catCounts = new Map();
  const archivedCatCounts = new Map();
  const tagCounts = new Map();
  const filtered = [];

  for (let i = 0; i < all.length; i++) {
    const p = all[i];
    if (p.use_count > 0 || p.last_used_at > 0) recentTotal++;
    if (p.archived) {
      archivedTotal++;
      archivedCatCounts.set(p.category, (archivedCatCounts.get(p.category) || 0) + 1);
    } else {
      total++;
      catCounts.set(p.category, (catCounts.get(p.category) || 0) + 1);
      for (let j = 0; j < p.tags.length; j++) {
        const tg = p.tags[j];
        tagCounts.set(tg, (tagCounts.get(tg) || 0) + 1);
      }
    }

    if (scope === "archived") {
      if (!p.archived) continue;
    } else if (scope === "recent") {
      if (!(p.use_count > 0 || p.last_used_at > 0)) continue;
    } else {
      if (p.archived) continue;
    }
    if (categoryId && categoryId !== "__ALL__" && p.category !== categoryId) continue;
    if (tagFilter && !hasTag(p.tags, tagFilter)) continue;
    if (langFilter && p.lang !== langFilter) continue;
    if (tokens && !matchesAllTokens(p._hay, tokens)) continue;
    filtered.push(p);
  }

  const fallbackSortKey = sortBy === "smart" ? "smart" : sortBy === "recent" ? "recent" : sortBy === "recent_used" ? "recent_used" : "used";
  filtered.sort(sortComparator(fallbackSortKey));

  const categoryFacets = categories.map((c) => {
    const activeCount = catCounts.get(c.id) || 0;
    const archivedCount = archivedCatCounts.get(c.id) || 0;
    return {
      id: c.id,
      label: c.label,
      description: c.description || "",
      count: scope === "archived" ? archivedCount : activeCount,
      activeCount,
      archivedCount,
    };
  });

  const tagFacets = [...tagCounts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => (b.count - a.count) || cmpStr(a.tag, b.tag))
    .slice(0, 24);

  return {
    items: filtered,
    stats: {
      total,
      filteredTotal: filtered.length,
      recentTotal,
      archivedTotal,
    },
    categoryFacets,
    tagFacets,
  };
}

export function computePromptLayout(width, customLeftW = null, customDetailW = null) {
  const w = Math.max(0, Math.round(Number(width) || 0));
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(v)));
  if (w >= 960) {
    const leftWidth = Number.isFinite(customLeftW) && customLeftW > 0
      ? clamp(customLeftW, 180, Math.min(340, w - 580))
      : 224;
    const detailWidth = Number.isFinite(customDetailW) && customDetailW > 0
      ? clamp(customDetailW, 340, Math.min(680, w - leftWidth - 280))
      : clamp(w * 0.40, 380, 520);
    return { isWide: true, isThreePane: true, leftWidth, detailWidth };
  }
  if (w >= 620) {
    const leftWidth = Number.isFinite(customLeftW) && customLeftW > 0
      ? clamp(customLeftW, 170, Math.min(260, w - 340))
      : 204;
    return { isWide: true, isThreePane: false, leftWidth, detailWidth: w - leftWidth };
  }
  return { isWide: false, isThreePane: false, leftWidth: 0, detailWidth: w };
}

function clonePrompt(p) {
  return {
    ...p,
    variants: (p.variants || []).map((v) => ({ ...v })),
    tags: Array.isArray(p.tags) ? p.tags.slice() : [],
  };
}

function promptEqual(a, b) {
  if (!a || !b) return false;
  if (
    a.id !== b.id || a.kind !== b.kind || a.title !== b.title || a.category !== b.category
    || a.prompt !== b.prompt || a.when_to_use !== b.when_to_use || a.dont_use_when !== b.dont_use_when
    || a.anti_pattern !== b.anti_pattern || a.notes !== b.notes || a.source !== b.source
    || a.lang !== b.lang || Boolean(a.pinned) !== Boolean(b.pinned) || Boolean(a.archived) !== Boolean(b.archived)
    || a.use_count !== b.use_count || a.last_used_at !== b.last_used_at
    || a.added_at !== b.added_at || a.updated_at !== b.updated_at
  ) return false;
  if (a.tags.length !== b.tags.length) return false;
  for (let i = 0; i < a.tags.length; i++) if (a.tags[i] !== b.tags[i]) return false;
  if (a.variants.length !== b.variants.length) return false;
  for (let i = 0; i < a.variants.length; i++) {
    const av = a.variants[i], bv = b.variants[i];
    if (av.label !== bv.label || av.lang !== bv.lang || av.text !== bv.text) return false;
  }
  return true;
}

/** What a person wrote in a prompt. A count, a pin or a date is not part of it. */
function writtenText(p) {
  return JSON.stringify([p.title, p.prompt, p.variants, p.when_to_use, p.dont_use_when, p.anti_pattern, p.notes, p.source, p.tags]);
}

function alignSparsePrompt(orig, normalizedIncoming, rawIncoming) {
  if (!rawIncoming || typeof rawIncoming !== "object") return clonePrompt(normalizedIncoming);
  const merged = clonePrompt(orig);
  const has = (k) => HAS_OWN.call(rawIncoming, k);
  const bodyChanged = has("prompt") || has("principle") || has("summary") || has("content");
  const variantsChanged = has("variants");
  if (has("kind")) merged.kind = normalizedIncoming.kind;
  if (has("title")) merged.title = normalizedIncoming.title;
  if (has("category")) merged.category = normalizedIncoming.category;
  if (bodyChanged) merged.prompt = normalizedIncoming.prompt;
  if (variantsChanged) merged.variants = normalizedIncoming.variants.map((v) => ({ ...v }));
  if (has("when_to_use")) merged.when_to_use = normalizedIncoming.when_to_use;
  if (has("dont_use_when")) merged.dont_use_when = normalizedIncoming.dont_use_when;
  if (has("anti_pattern")) merged.anti_pattern = normalizedIncoming.anti_pattern;
  if (has("notes")) merged.notes = normalizedIncoming.notes;
  if (has("source")) merged.source = normalizedIncoming.source;
  if (has("tags")) merged.tags = normalizedIncoming.tags.slice();
  if (has("pinned")) merged.pinned = normalizedIncoming.pinned;
  if (has("archived") || has("status")) merged.archived = normalizedIncoming.archived;
  if (has("use_count")) merged.use_count = normalizedIncoming.use_count;
  if (has("last_used_at")) merged.last_used_at = normalizedIncoming.last_used_at;
  if (has("added_at")) merged.added_at = normalizedIncoming.added_at;
  if (has("updated_at")) merged.updated_at = normalizedIncoming.updated_at;
  if (has("lang")) merged.lang = normalizedIncoming.lang;
  else if (bodyChanged || variantsChanged) merged.lang = inferLang(merged.prompt, merged.variants);
  return merged;
}

export function mergeImportedStore(currentStore, incomingStore, { mode = "merge" } = {}) {
  const cur = normalizeStore(currentStore);
  const inc = normalizeStore(incomingStore);
  const rawIncomingPrompts = Array.isArray(incomingStore?.prompts) ? incomingStore.prompts : null;
  const rawById = new Map();
  if (rawIncomingPrompts) {
    for (let i = 0; i < rawIncomingPrompts.length; i++) {
      const rp = rawIncomingPrompts[i];
      const id = String(rp?.id ?? "").trim();
      if (id && !rawById.has(id)) rawById.set(id, rp);
    }
  }
  const hasExplicitCategories = Array.isArray(incomingStore?.categories) && incomingStore.categories.length > 0;

  if (mode === "align") {
    const isFreshEmpty = cur.prompts.length === 0 && cur.trash.length === 0 && hasExplicitCategories;
    const catMap = new Map();
    let categoriesUpdated = 0;
    if (isFreshEmpty) {
      for (let i = 0; i < inc.categories.length; i++) {
        const c = inc.categories[i];
        catMap.set(c.id, { ...c });
      }
      if (inc.categories.length > 0) categoriesUpdated = inc.categories.length;
    } else {
      for (let i = 0; i < cur.categories.length; i++) {
        catMap.set(cur.categories[i].id, { ...cur.categories[i] });
      }
      if (hasExplicitCategories) {
        for (let i = 0; i < inc.categories.length; i++) {
          const c = inc.categories[i];
          const prev = catMap.get(c.id);
          // A category has no 回收站, so a name or note that was given to it here stays.
          const label = prev && prev.label !== prev.id ? prev.label : c.label;
          const description = prev?.description || c.description;
          if (!prev || prev.label !== label || prev.description !== description) {
            catMap.set(c.id, { id: c.id, label, description });
            categoriesUpdated++;
          }
        }
      }
    }

    const byId = new Map();
    for (let i = 0; i < cur.prompts.length; i++) byId.set(cur.prompts[i].id, clonePrompt(cur.prompts[i]));
    let trashList = cur.trash.map(clonePrompt);

    let nextPromptNum = Math.max(cur.nextPromptNum, inc.nextPromptNum);
    let nextPrincipleNum = Math.max(cur.nextPrincipleNum, inc.nextPrincipleNum);
    // Two libraries give out the same numbers, so the prompt that came in may be another one altogether.
    // It gets the number; the text that was here goes to 回收站 under a free one, where it can be seen and restored.
    const keepOld = (old) => {
      const { id, nextNum } = nextPromptId({ nextPromptNum, nextPrincipleNum }, old.kind);
      if (old.kind === "principle") nextPrincipleNum = nextNum;
      else nextPromptNum = nextNum;
      return { ...old, id };
    };

    let added = 0, updated = 0, skipped = 0, replaced = 0;
    for (let i = 0; i < inc.prompts.length; i++) {
      const p = inc.prompts[i];
      const origActive = byId.get(p.id);
      const origTrash = !origActive && trashList.length > 0 ? trashList.find((t) => t.id === p.id) : null;
      const mergeBase = origActive ?? origTrash ?? null;
      const aligned = mergeBase ? alignSparsePrompt(mergeBase, p, rawById.get(p.id)) : clonePrompt(p);
      if (!catMap.has(aligned.category)) {
        const incCat = inc.categories.find((c) => c.id === aligned.category);
        catMap.set(aligned.category, incCat ? { ...incCat } : { id: aligned.category, label: aligned.category, description: "" });
        categoriesUpdated++;
      }
      if (!origActive) {
        byId.set(p.id, aligned);
        added++;
        if (origTrash) {
          trashList = trashList
            .filter((t) => t.id !== p.id || writtenText(t) !== writtenText(aligned))
            .map((t) => (t.id === p.id ? keepOld(t) : t));
        }
      } else if (promptEqual(origActive, aligned)) {
        skipped++;
      } else {
        byId.set(p.id, aligned);
        updated++;
        if (writtenText(origActive) !== writtenText(aligned)) {
          trashList.push(keepOld(origActive));
          replaced++;
        }
      }
    }

    // Under what was deleted here: of two with one number the list shows the last.
    const incTrash = inc.trash.filter((t) => !trashList.some((existing) => promptEqual(existing, t)));
    trashList = [...incTrash.map(clonePrompt), ...trashList];

    const metaUpdated = nextPromptNum !== cur.nextPromptNum || nextPrincipleNum !== cur.nextPrincipleNum;

    const nextStore = {
      version: 1,
      revision: cur.revision,
      categories: [...catMap.values()],
      prompts: [...byId.values()],
      trash: trashList,
      nextPromptNum,
      nextPrincipleNum,
      updatedAt: new Date().toISOString(),
    };
    return { store: nextStore, added, updated, replaced, skipped, trashSynced: incTrash.length, categoriesUpdated, metaUpdated };
  }

  const catMap = new Map();
  for (let i = 0; i < cur.categories.length; i++) {
    catMap.set(cur.categories[i].id, { ...cur.categories[i] });
  }
  const incCatById = new Map();
  for (let i = 0; i < inc.categories.length; i++) {
    const c = inc.categories[i];
    if (!incCatById.has(c.id)) incCatById.set(c.id, c);
  }
  let categoriesUpdated = 0;
  for (const [cid, curCat] of catMap) {
    const incCat = incCatById.get(cid);
    if (incCat && !curCat.description && incCat.description) {
      catMap.set(cid, { ...curCat, description: incCat.description });
      categoriesUpdated++;
    }
  }
  const trashIds = new Set();
  for (let i = 0; i < cur.trash.length; i++) {
    if (cur.trash[i]?.id) trashIds.add(cur.trash[i].id);
  }

  const byId = new Map();
  const byTitleKind = new Map();
  for (let i = 0; i < cur.prompts.length; i++) {
    const p = cur.prompts[i];
    byId.set(p.id, p);
    const tk = `${p.kind}:${p.title.toLowerCase()}`;
    if (!byTitleKind.has(tk)) byTitleKind.set(tk, p.id);
  }

  let added = 0, updated = 0, skipped = 0;
  for (let i = 0; i < inc.prompts.length; i++) {
    const p = inc.prompts[i];
    const tk = `${p.kind}:${p.title.toLowerCase()}`;
    const existingId = byId.has(p.id) ? p.id : byTitleKind.get(tk);
    if (!existingId) {
      if (trashIds.has(p.id)) {
        skipped++;
        continue;
      }
      const cloned = clonePrompt(p);
      byId.set(p.id, cloned);
      if (!byTitleKind.has(tk)) byTitleKind.set(tk, p.id);
      if (!catMap.has(cloned.category)) {
        catMap.set(cloned.category, incCatById.get(cloned.category) ? { ...incCatById.get(cloned.category) } : { id: cloned.category, label: cloned.category, description: "" });
      }
      added++;
      continue;
    }

    const orig = byId.get(existingId);
    let target = orig;
    let changed = false;

    const ensureCloned = () => {
      if (target === orig) {
        target = clonePrompt(orig);
        byId.set(existingId, target);
      }
    };

    if (p.variants.length > 0) {
      let seenVarTexts = null;
      for (let v = 0; v < p.variants.length; v++) {
        const vt = p.variants[v].text.trim();
        if (!seenVarTexts) {
          seenVarTexts = new Set();
          for (let tv = 0; tv < target.variants.length; tv++) seenVarTexts.add(target.variants[tv].text.trim());
        }
        if (!seenVarTexts.has(vt)) {
          ensureCloned();
          target.variants.push({ ...p.variants[v] });
          seenVarTexts.add(vt);
          changed = true;
        }
      }
    }

    if (p.tags.length > 0) {
      let tagSet = null;
      for (let t = 0; t < p.tags.length; t++) {
        const tg = p.tags[t];
        if (!tagSet) {
          tagSet = new Set(target.tags);
        }
        if (!tagSet.has(tg)) {
          ensureCloned();
          target.tags.push(tg);
          tagSet.add(tg);
          changed = true;
        }
      }
    }

    if (target.kind === "principle" && target.prompt === target.title && p.prompt && p.prompt !== p.title) {
      ensureCloned();
      target.prompt = p.prompt;
      changed = true;
    }
    if (!target.when_to_use && p.when_to_use) { ensureCloned(); target.when_to_use = p.when_to_use; changed = true; }
    if (!target.dont_use_when && p.dont_use_when) { ensureCloned(); target.dont_use_when = p.dont_use_when; changed = true; }
    if (!target.anti_pattern && p.anti_pattern) { ensureCloned(); target.anti_pattern = p.anti_pattern; changed = true; }
    if (!target.notes && p.notes) { ensureCloned(); target.notes = p.notes; changed = true; }
    if (!target.source && p.source) { ensureCloned(); target.source = p.source; changed = true; }

    if (changed) {
      target.lang = inferLang(target.prompt, target.variants);
      updated++;
    } else {
      skipped++;
    }
  }

  const nextPromptNum = Math.max(cur.nextPromptNum, inc.nextPromptNum);
  const nextPrincipleNum = Math.max(cur.nextPrincipleNum, inc.nextPrincipleNum);
  const metaUpdated = nextPromptNum !== cur.nextPromptNum || nextPrincipleNum !== cur.nextPrincipleNum;
  const nextStore = {
    version: 1,
    revision: cur.revision,
    categories: [...catMap.values()],
    prompts: [...byId.values()],
    trash: cur.trash,
    nextPromptNum,
    nextPrincipleNum,
    updatedAt: new Date().toISOString(),
  };
  return { store: nextStore, added, updated, replaced: 0, skipped, trashSynced: 0, categoriesUpdated, metaUpdated };
}

export function mergeUndoState(prevUndo, nextUndo) {
  if (!nextUndo?.items?.length) return prevUndo ?? null;
  if (!prevUndo || prevUndo.kind !== nextUndo.kind) return nextUndo;
  const seen = new Set();
  const items = [];
  for (const it of [...prevUndo.items, ...nextUndo.items]) {
    if (!it?.id || seen.has(it.id)) continue;
    seen.add(it.id);
    items.push(it);
  }
  const label = nextUndo.kind === "archive"
    ? `已归档 ${items.length} 条 Prompt`
    : `已删除 ${items.length} 条 Prompt`;
  return { kind: nextUndo.kind, items, label };
}

function fenceForText(text) {
  const s = String(text ?? "");
  let maxRun = 0;
  let cur = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 96) { // '`'
      cur++;
      if (cur > maxRun) maxRun = cur;
    } else {
      cur = 0;
    }
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

function safeJsonStringify(val, space = undefined) {
  return JSON.stringify(val, null, space).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function mdHeadingSafe(s) {
  return String(s ?? "")
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .replace(/`+/g, (m) => "'".repeat(m.length))
    .trim();
}

function needsJsonTextEncoding(text) {
  return typeof text === "string" && (text.includes("\r") || text.includes("\u2028") || text.includes("\u2029"));
}

function formatMetaBlock(p, bucket) {
  const fields = [
    ["id", p.id],
    ["bucket", bucket],
    ["kind", p.kind],
    ["title", p.title],
    ["category", p.category],
    ["lang", p.lang],
    ["pinned", Boolean(p.pinned)],
    ["archived", Boolean(p.archived)],
    ["use_count", p.use_count],
    ["last_used_at", p.last_used_at],
    ["added_at", p.added_at],
    ["updated_at", p.updated_at],
    ["tags", p.tags],
    ["source", p.source],
    ["when_to_use", p.when_to_use],
    ["dont_use_when", p.dont_use_when],
    ["anti_pattern", p.anti_pattern],
    ["notes", p.notes],
  ];
  return fields.map(([k, v]) => `${k}: ${safeJsonStringify(v)}`).join("\n");
}

function emitMarkdownItem(lines, p, bucket) {
  lines.push(`### [${mdHeadingSafe(p.id)}] ${mdHeadingSafe(p.title)}`, ``);
  const metaText = formatMetaBlock(p, bucket);
  const metaFence = fenceForText(metaText);
  lines.push(`${metaFence}yaml herdr-meta`, metaText, metaFence, ``);
  const bodyLabel = p.kind === "principle" ? "思维心法正文" : "Prompt 正文";
  if (needsJsonTextEncoding(p.prompt)) {
    const encoded = safeJsonStringify(p.prompt);
    const bodyFence = fenceForText(encoded);
    lines.push(`#### ${bodyLabel}`, ``, `${bodyFence}json herdr-body {"json":true}`, encoded, bodyFence, ``);
  } else {
    const bodyFence = fenceForText(p.prompt);
    lines.push(`#### ${bodyLabel}`, ``, `${bodyFence}text herdr-body`);
    if (p.prompt.length > 0) lines.push(p.prompt);
    lines.push(bodyFence, ``);
  }
  for (let i = 0; i < p.variants.length; i++) {
    const v = p.variants[i];
    const encodedMode = needsJsonTextEncoding(v.text);
    const body = encodedMode ? safeJsonStringify(v.text) : v.text;
    const vf = fenceForText(body);
    const vInfo = safeJsonStringify(encodedMode ? { label: v.label, lang: v.lang, json: true } : { label: v.label, lang: v.lang });
    const langTag = encodedMode ? "json" : "text";
    lines.push(`#### 变体：${mdHeadingSafe(v.label)} [${v.lang}]`, ``, `${vf}${langTag} herdr-variant ${vInfo}`);
    if (body.length > 0) lines.push(body);
    lines.push(vf, ``);
  }
}

export function formatExportMarkdown(store) {
  const s = normalizeStore(store);
  const activeCount = s.prompts.filter((p) => !p.archived).length;
  const archivedCount = s.prompts.length - activeCount;
  const headerObj = {
    format: "herdr-prompts-md-v2",
    version: s.version,
    nextPromptNum: s.nextPromptNum,
    nextPrincipleNum: s.nextPrincipleNum,
    updatedAt: s.updatedAt,
    categories: s.categories,
  };
  const headerJson = safeJsonStringify(headerObj, 2);
  const headerFence = fenceForText(headerJson);

  const lines = [
    `# Herdr Prompt 库导出`,
    ``,
    `> 导出时间：${todayIso()} · 活跃 ${activeCount} 条 · 已归档 ${archivedCount} 条 · 回收站 ${s.trash.length} 条 · 分类 ${s.categories.length} 个`,
    ``,
    `${headerFence}json herdr-store`,
    headerJson,
    headerFence,
    ``,
  ];

  if (s.categories.length) {
    lines.push(`## 分类目录 (${s.categories.length})`, ``);
    for (const cat of s.categories) {
      const desc = cat.description ? ` — ${mdHeadingSafe(cat.description)}` : "";
      lines.push(`- ${mdHeadingSafe(cat.label)} (${mdHeadingSafe(cat.id)})${desc}`);
    }
    lines.push(``);
  }

  // Export in exact original store.prompts order (single truth, zero order drift).
  if (s.prompts.length) {
    lines.push(`## Prompt 列表 (${s.prompts.length})`, ``);
    for (const p of s.prompts) emitMarkdownItem(lines, p, "prompts");
  }
  if (s.trash.length) {
    lines.push(`## 回收站 (${s.trash.length})`, ``);
    for (const t of s.trash) emitMarkdownItem(lines, t, "trash");
  }
  return lines.join("\n");
}

function parseMetaLineValue(key, rawVal) {
  const v = rawVal.trim();
  if (!v) {
    if (key === "tags") return [];
    if (key === "pinned" || key === "archived") return false;
    if (key === "use_count" || key === "last_used_at") return 0;
    return "";
  }
  try {
    return JSON.parse(v);
  } catch {
    if (key === "tags") {
      return v.replace(/^\[|\]$/g, "").split(/[,，]/).map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    }
    if (key === "pinned" || key === "archived") return v.toLowerCase() === "true";
    if (key === "use_count" || key === "last_used_at") {
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    }
    return v;
  }
}

function parseMetaBlock(blockText) {
  const out = {};
  const lines = blockText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    if (!key) continue;
    out[key] = parseMetaLineValue(key, line.slice(colon + 1));
  }
  return out;
}

function parseLegacyMarkdown(lines) {
  const categories = [];
  const catByLabel = new Map();
  const prompts = [];
  let curCatId = "general";
  let cur = null;
  let expecting = null; // "body" | { variantLabel }
  let inFence = false;
  let fenceLen = 0;
  let fenceBuf = [];

  const flush = () => {
    if (cur && cur.id) prompts.push(cur);
    cur = null;
    expecting = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inFence) {
      const closeRe = new RegExp(`^\`{${fenceLen}}\\s*$`);
      if (closeRe.test(line)) {
        const text = fenceBuf.join("\n");
        if (cur) {
          if (expecting === "body") cur.prompt = text;
          else if (expecting && expecting.variantLabel) {
            cur.variants.push({ label: expecting.variantLabel, lang: RE_CJK.test(text) ? "zh" : "en", text });
          }
        }
        inFence = false;
        fenceLen = 0;
        fenceBuf = [];
        expecting = null;
      } else {
        fenceBuf.push(line);
      }
      continue;
    }
    const openMatch = line.match(/^(`{3,})(.*)$/);
    if (openMatch && cur) {
      inFence = true;
      fenceLen = openMatch[1].length;
      fenceBuf = [];
      if (!expecting) expecting = "body";
      continue;
    }
    const h2 = line.match(/^##\s+(.+?)(?:\s*\(\d+\))?\s*$/);
    if (h2) {
      flush();
      const label = h2[1].trim();
      if (!catByLabel.has(label)) {
        const id = label;
        catByLabel.set(label, id);
        categories.push({ id, label, description: "" });
      }
      curCatId = catByLabel.get(label);
      continue;
    }
    const h3 = line.match(/^###\s+\[([^\]]+)\]\s+(.+)$/);
    if (h3) {
      flush();
      cur = { id: h3[1].trim(), title: h3[2].trim(), category: curCatId, prompt: "", variants: [], tags: [] };
      expecting = "body";
      continue;
    }
    if (!cur) continue;
    const h4 = line.match(/^####\s+变体[：:]\s*(.+)$/);
    if (h4) {
      expecting = { variantLabel: h4[1].trim() };
      continue;
    }
    const metaBullet = line.match(/^-\s+\*\*([^*]+)\*\*[：:]\s*(.+)$/);
    if (metaBullet) {
      const k = metaBullet[1].trim();
      const v = metaBullet[2].trim();
      if (k === "适用时机") cur.when_to_use = v;
      else if (k === "何时勿用") cur.dont_use_when = v;
      else if (k === "常见反例") cur.anti_pattern = v;
      else if (k === "备注" || k === "备注 / 避坑说明") cur.notes = v;
      else if (k === "来源") cur.source = v;
      else if (k === "标签") cur.tags = v.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
    }
  }
  flush();
  if (!prompts.length) return { ok: false, error: "未在 Markdown 中识别到有效的 Prompt 数据" };
  return {
    ok: true,
    format: "herdr-prompts-md-legacy",
    store: normalizeStore({ categories: categories.length ? categories : undefined, prompts }),
  };
}

const FENCE_ROLE_RE = /^([a-z0-9_-]+)\s+(herdr-store|herdr-meta|herdr-body|herdr-variant)(?:\s+([\s\S]*))?$/i;

export function parseImportMarkdown(markdownText) {
  const src = String(markdownText ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!src.trim()) return { ok: false, error: "Markdown 文件为空" };
  const lines = src.split("\n");

  let storeMeta = null;
  const prompts = [];
  const trash = [];
  const seenActiveIds = new Set();
  let currentItem = null;
  let currentItemHeading = null;
  let currentItemHasBody = false;
  let currentBucket = "prompts";
  let lastHeading = null;
  let lastVariantHeading = null;
  let structuredBlocks = 0;

  let inFence = false;
  let fenceLen = 0;
  let fenceInfo = "";
  let fenceBuf = [];

  const flushItem = () => {
    if (!currentItem) return null;
    if (!currentItemHasBody) {
      return `条目 ${currentItem.id || "(无 ID)"} 缺少 herdr-body 正文块`;
    }
    if (!currentItem.title && currentItemHeading?.title) currentItem.title = currentItemHeading.title;
    if (!currentItem.id && currentItemHeading?.id) currentItem.id = currentItemHeading.id;
    // Full v2 store exports explicitly include variants:[] for 0-variant items; sparse MD snippets omit variants when absent.
    if (storeMeta !== null && !HAS_OWN.call(currentItem, "variants")) {
      currentItem.variants = [];
    }
    const itemId = String(currentItem.id ?? "").trim();
    if (!itemId) return "Markdown 条目缺少有效 id";
    if (currentBucket === "trash") {
      trash.push(currentItem);
    } else {
      if (seenActiveIds.has(itemId)) return `Markdown 包含重复的活跃条目 ID：${itemId}`;
      seenActiveIds.add(itemId);
      prompts.push(currentItem);
    }
    currentItem = null;
    currentItemHeading = null;
    currentItemHasBody = false;
    currentBucket = "prompts";
    return null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inFence) {
      const closeRe = new RegExp(`^\`{${fenceLen}}\\s*$`);
      if (closeRe.test(line)) {
        const content = fenceBuf.join("\n");
        const info = fenceInfo.trim();
        const roleMatch = FENCE_ROLE_RE.exec(info);
        if (roleMatch) {
          const role = roleMatch[2].toLowerCase();
          const rest = (roleMatch[3] || "").trim();
          if (role === "herdr-store") {
            structuredBlocks++;
            if (storeMeta !== null) return { ok: false, error: "Markdown 包含重复的 herdr-store 元数据块" };
            let parsed;
            try {
              parsed = JSON.parse(content);
            } catch (e) {
              return { ok: false, error: `Markdown 元数据 herdr-store JSON 解析失败：${e?.message ?? e}` };
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              return { ok: false, error: "Markdown herdr-store 必须为 JSON 对象" };
            }
            if (parsed.format && parsed.format !== "herdr-prompts-md-v2") {
              return { ok: false, error: `不支持的 Markdown 导出格式版本：${parsed.format}` };
            }
            if (parsed.version !== undefined && parsed.version !== 1) {
              return { ok: false, error: `不支持的 Store 版本：${parsed.version}` };
            }
            storeMeta = parsed;
          } else if (role === "herdr-meta") {
            structuredBlocks++;
            const err = flushItem();
            if (err) return { ok: false, error: err };
            const meta = parseMetaBlock(content);
            const metaId = String(meta.id ?? "").trim();
            if (!metaId) return { ok: false, error: "Markdown herdr-meta 缺少 id 字段" };
            currentBucket = meta.bucket === "trash" ? "trash" : "prompts";
            delete meta.bucket;
            currentItemHeading = lastHeading;
            lastHeading = null;
            currentItem = { ...meta };
            currentItemHasBody = false;
          } else if (role === "herdr-body") {
            structuredBlocks++;
            if (!currentItem) return { ok: false, error: "发现孤立的 herdr-body 块（缺少前导 herdr-meta）" };
            if (currentItemHasBody) return { ok: false, error: `条目 ${currentItem.id} 包含重复的 herdr-body 块` };
            let bodyOpts = null;
            if (rest) {
              try { bodyOpts = JSON.parse(rest); }
              catch (e) { return { ok: false, error: `herdr-body 头部 JSON 无效：${e?.message ?? e}` }; }
            }
            if (bodyOpts?.json === true) {
              try {
                const decoded = JSON.parse(content);
                if (typeof decoded !== "string") return { ok: false, error: `条目 ${currentItem.id} JSON 正文必须为字符串` };
                currentItem.prompt = decoded;
              } catch (e) {
                return { ok: false, error: `条目 ${currentItem.id} JSON 正文解析失败：${e?.message ?? e}` };
              }
            } else {
              currentItem.prompt = content;
            }
            currentItemHasBody = true;
          } else if (role === "herdr-variant") {
            structuredBlocks++;
            if (!currentItem) return { ok: false, error: "发现孤立的 herdr-variant 块（缺少前导 herdr-meta）" };
            let vMeta = null;
            if (rest) {
              try { vMeta = JSON.parse(rest); }
              catch (e) { return { ok: false, error: `herdr-variant 头部 JSON 无效：${e?.message ?? e}` }; }
            }
            let text = content;
            if (vMeta?.json === true) {
              try {
                const decoded = JSON.parse(content);
                if (typeof decoded !== "string") return { ok: false, error: `条目 ${currentItem.id} JSON 变体必须为字符串` };
                text = decoded;
              } catch (e) {
                return { ok: false, error: `条目 ${currentItem.id} JSON 变体解析失败：${e?.message ?? e}` };
              }
            }
            if (!Array.isArray(currentItem.variants)) currentItem.variants = [];
            const label = String(vMeta?.label ?? lastVariantHeading?.label ?? `变体 ${currentItem.variants.length + 1}`).trim();
            const lang = vMeta?.lang || lastVariantHeading?.lang || (RE_CJK.test(text) ? "zh" : "en");
            currentItem.variants.push({ label, lang, text });
          }
        }
        inFence = false;
        fenceLen = 0;
        fenceInfo = "";
        fenceBuf = [];
      } else {
        fenceBuf.push(line);
      }
      continue;
    }

    const openMatch = line.match(/^(`{3,})(.*)$/);
    if (openMatch) {
      inFence = true;
      fenceLen = openMatch[1].length;
      fenceInfo = openMatch[2] || "";
      fenceBuf = [];
      continue;
    }

    const h3 = line.match(/^###\s+\[([^\]]+)\]\s+(.+)$/);
    if (h3) {
      lastHeading = { id: h3[1].trim(), title: h3[2].trim() };
      continue;
    }
    const h4v = line.match(/^####\s+变体[：:]\s*(.+?)(?:\s+\[(zh|en|bilingual)\])?\s*$/);
    if (h4v) {
      lastVariantHeading = { label: h4v[1].trim(), lang: h4v[2] || "" };
    }
  }
  if (inFence) {
    return { ok: false, error: "Markdown 代码块在文件末尾未闭合（可能已截断）" };
  }
  const flushErr = flushItem();
  if (flushErr) return { ok: false, error: flushErr };

  if (structuredBlocks === 0) {
    return parseLegacyMarkdown(lines);
  }
  if (!storeMeta && prompts.length === 0 && trash.length === 0) {
    return { ok: false, error: "未在 Markdown 中识别到有效的 Prompt 数据" };
  }

  const rawStore = {
    version: storeMeta?.version ?? 1,
    categories: Array.isArray(storeMeta?.categories) ? storeMeta.categories : undefined,
    prompts,
    trash,
    nextPromptNum: storeMeta?.nextPromptNum,
    nextPrincipleNum: storeMeta?.nextPrincipleNum,
    updatedAt: storeMeta?.updatedAt,
  };
  return {
    ok: true,
    format: String(storeMeta?.format || "herdr-prompts-md-v2"),
    rawStore,
    store: normalizeStore(rawStore),
  };
}

export function isRowMenuBadgeHit(boundsWidth, localX, zoom = 1) {
  const z = Number(zoom) || 1;
  const w = Number(boundsWidth) / z;
  const x = Number(localX) / z;
  if (!Number.isFinite(w) || !Number.isFinite(x) || w <= 0) return false;
  return x >= w - 42;
}

export function toggleBatchKey(set, id) {
  const next = new Set(set);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

// Single-source-of-truth navigation model for BOTH narrow sidebar (single unified pill bar)
// and wide 3-pane sidebar (concise top scopes + scenario categories).
// Eliminates redundant `全部` vs `全部分类`, drops `已置顶`/`思维心法` tabs, and progressively
// reveals `已归档` only when archived items exist (or archived view is active).
/**
 * The deleted prompts that match, the last one deleted first. Of two with one number, the newer.
 * They are not prepared: this runs in a draw, and the engine stops a draw that prepares a few hundred.
 */
export function listTrash(store, query = "") {
  const seen = new Set();
  const list = [...store.trash].reverse().filter((p) => !seen.has(p.id) && seen.add(p.id));
  if (!query.trim()) return list;
  const hits = new Set(buildPromptPlan(prepareTrash(store, list), { scope: "all", categoryId: "__ALL__", query }).items.map((p) => p.id));
  return list.filter((p) => hits.has(p.id));
}

export function prepareTrash(store, list) {
  return preparePrompts({ categories: store.categories, prompts: list.map((p) => ({ ...p, archived: false })) });
}

export function buildPromptNavModel({
  stats = {},
  categoryFacets = [],
  scope = "all",
  categoryId = "__ALL__",
  tagFilter = null,
} = {}) {
  const effScope = scope === "archived" || scope === "recent" || scope === "trash" ? scope : "all";
  const effCat = categoryId || "__ALL__";
  const total = Math.max(0, Number(stats?.total) || 0);
  const recentTotal = Math.max(0, Number(stats?.recentTotal) || 0);
  const archivedTotal = Math.max(0, Number(stats?.archivedTotal) || 0);
  const showArchived = archivedTotal > 0 || effScope === "archived";
  const trashTotal = Math.max(0, Number(stats?.trashTotal) || 0);
  const showTrash = trashTotal > 0 || effScope === "trash";

  const wideScopes = [
    { id: "all", domId: "pm-sc-all", label: "全部 Prompt", count: total, active: effScope === "all" && effCat === "__ALL__" && !tagFilter },
    { id: "recent", domId: "pm-sc-recent", label: "🔥 常用", count: recentTotal, active: effScope === "recent" && effCat === "__ALL__" && !tagFilter },
  ];
  if (showArchived) {
    wideScopes.push({
      id: "archived",
      domId: "pm-sc-archived",
      label: "📦 已归档",
      count: archivedTotal,
      active: effScope === "archived" && effCat === "__ALL__" && !tagFilter,
    });
  }
  if (showTrash) wideScopes.push({ id: "trash", domId: "pm-sc-trash", label: "🗑 回收站", count: trashTotal, active: effScope === "trash" });

  const narrowPills = [
    { kind: "scope", id: "all", domId: "pm-n-all", label: "全部", count: total, active: effScope === "all" && effCat === "__ALL__" },
    { kind: "scope", id: "recent", domId: "pm-n-rec", label: "常用", count: recentTotal, active: effScope === "recent" && effCat === "__ALL__" },
  ];
  const cats = Array.isArray(categoryFacets) ? categoryFacets : [];
  for (let i = 0; i < cats.length; i++) {
    const c = cats[i];
    if (!c?.id) continue;
    const visible = c.count > 0 || (effScope !== "archived" && c.archivedCount > 0) || c.id === effCat;
    if (!visible) continue;
    narrowPills.push({
      kind: "category",
      id: c.id,
      domId: `pm-nc-${c.id}`,
      label: c.label,
      count: effScope !== "archived" && c.count === 0 && c.archivedCount > 0 ? `归${c.archivedCount}` : c.count,
      active: effCat === c.id && effScope !== "archived",
    });
  }
  if (showArchived) {
    narrowPills.push({
      kind: "scope",
      id: "archived",
      domId: "pm-n-ar",
      label: "归档",
      count: archivedTotal,
      active: effScope === "archived",
    });
  }
  if (showTrash) narrowPills.push({ kind: "scope", id: "trash", domId: "pm-n-trash", label: "回收站", count: trashTotal, active: effScope === "trash" });

  return { wideScopes, narrowPills, showArchived };
}
