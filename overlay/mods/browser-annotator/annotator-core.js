// Pure zero-dependency core for Herdr Browser Annotator:
// - Target URL / local HTML normalization
// - Element & screenshot annotation validation & structured Agent fix prompt builder
// - Herdr agent terminal parser & terminal-browser DB path discovery

export function normalizeTargetUrl(raw, cwd = "") {
  const s = String(raw ?? "").trim();
  if (!s || /[\0\r\n]/.test(s) || /^(?:javascript|data|vbscript):/i.test(s)) return null;
  if (/^https?:\/\//i.test(s) || /^file:\/\//i.test(s)) {
    return { kind: /^file:\/\//i.test(s) ? "file" : "url", target: s };
  }
  if (
    /^localhost(?::\d+)?(?:[/?#]|$)/i.test(s)
    || /^\[::1\](?::\d+)?(?:[/?#]|$)/.test(s)
    || /^127\.0\.0\.1(?::\d+)?(?:[/?#]|$)/.test(s)
    || /^0\.0\.0\.0(?::\d+)?(?:[/?#]|$)/.test(s)
    || /^192\.168\.\d{1,3}\.\d{1,3}(?::\d+)?(?:[/?#]|$)/.test(s)
    || /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}(?::\d+)?(?:[/?#]|$)/.test(s)
    || /^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}(?::\d+)?(?:[/?#]|$)/.test(s)
    || /^[a-z0-9-]+\.local(?::\d+)?(?:[/?#]|$)/i.test(s)
    || /^:\d+(?:[/?#]|$)/.test(s)
  ) {
    const clean = s.startsWith(":") ? `localhost${s}` : s;
    return { kind: "url", target: `http://${clean}` };
  }
  if (s.startsWith("/") || s.startsWith("~/") || s.startsWith("./") || s.startsWith("../") || /\.html?$/i.test(s)) {
    const abs = s.startsWith("/") || s.startsWith("~/")
      ? s
      : (cwd ? `${String(cwd).replace(/\/+$/, "")}/${s.replace(/^\.\//, "")}` : s);
    return { kind: "file", target: abs };
  }
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:\/.*)?$/i.test(s)) {
    return { kind: "url", target: `https://${s}` };
  }
  return { kind: "url", target: `https://${s}` };
}

export function normalizeAnnotation(raw, idx = 0) {
  const a = raw && typeof raw === "object" ? raw : {};
  const kind = a.kind === "drawing" ? "drawing" : "element";
  return {
    index: Number(a.index) || idx + 1,
    kind,
    selector: String(a.selector ?? "").trim().slice(0, 400),
    xpath: String(a.xpath ?? "").trim().slice(0, 400),
    tag: String(a.tag ?? "").toLowerCase().slice(0, 32),
    id: String(a.id ?? "").slice(0, 120),
    classes: String(a.classes ?? "").slice(0, 240),
    text: String(a.text ?? "").trim().slice(0, 200),
    component: String(a.component ?? "").trim().slice(0, 120),
    rect: a.rect && typeof a.rect === "object"
      ? {
        x: Math.round(Number(a.rect.x) || 0),
        y: Math.round(Number(a.rect.y) || 0),
        w: Math.round(Number(a.rect.w ?? a.rect.width) || 0),
        h: Math.round(Number(a.rect.h ?? a.rect.height) || 0),
      }
      : null,
    styles: a.styles && typeof a.styles === "object" ? a.styles : null,
    outerHtml: String(a.outerHtml ?? "").trim().slice(0, 600),
    shape: kind === "drawing" ? String(a.shape || "rect") : null,
    comment: String(a.comment ?? "").trim().slice(0, 2000),
  };
}

const SHOT_LINE = "- 标注截图 (请直接读取查看): ";
export const screenshotInPrompt = (prompt) => String(prompt ?? "").split("\n").find((l) => l.startsWith(SHOT_LINE))?.slice(SHOT_LINE.length) ?? "";

// Page text goes in as a paste. An ESC [201~ hidden in it would end the paste, and the rest would count as typed.
export const pasteSafe = (text) => String(text ?? "").replace(/[^\P{Cc}\n\t]/gu, "");

export function buildFixPrompt({
  url = "",
  localPath = "",
  title = "",
  viewport = null,
  screenshotPath = "",
  annotations = [],
  globalNote = "",
} = {}) {
  const list = (Array.isArray(annotations) ? annotations : []).map((a, i) => normalizeAnnotation(a, i));
  const lines = [
    "请根据以下网页 / HTML 视觉标注与元素信息定位源码并完成修复：",
    "",
    "## 页面上下文",
    title ? `- 标题: ${title}` : null,
    url ? `- URL: ${url}` : null,
    localPath ? `- 本地文件: ${localPath}` : null,
    viewport?.width && viewport?.height ? `- 视口尺寸: ${viewport.width}x${viewport.height}` : null,
    screenshotPath ? `${SHOT_LINE}${screenshotPath}` : null,
  ].filter(Boolean);

  if (String(globalNote ?? "").trim()) {
    lines.push("", "## 总体修改说明", String(globalNote).trim());
  }

  if (list.length > 0) {
    lines.push("", `## 标注清单 (${list.length} 项)`);
    for (const item of list) {
      lines.push("", `### #${item.index} ${item.kind === "drawing" ? `[截图标注 · ${item.shape}]` : `[元素 <${item.tag || "node"}>]`}`);
      if (item.comment) lines.push(`- 修改要求: ${item.comment}`);
      if (item.selector) lines.push(`- CSS Selector: \`${item.selector}\``);
      if (item.component) lines.push(`- 组件线索: \`${item.component}\``);
      if (item.rect) lines.push(`- 坐标区域: x=${item.rect.x}, y=${item.rect.y}, w=${item.rect.w}, h=${item.rect.h}`);
      if (item.text) lines.push(`- 文本内容: "${item.text.replace(/\s+/g, " ")}"`);
      if (item.styles) {
        const stPairs = Object.entries(item.styles).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);
        if (stPairs.length) lines.push(`- 计算样式: ${stPairs.join("; ")}`);
      }
      if (item.outerHtml) lines.push("- DOM 片段:", "```html", item.outerHtml, "```");
    }
  }

  lines.push("", "## 交付要求", "1. 先定位对应组件/HTML/CSS 源码再精准修改。", "2. 修改后说明改动文件与验证结果。");
  return pasteSafe(lines.join("\n"));
}

const SHELL_APPS = new Set(["shell", "zsh", "bash", "sh", "fish", "nu", "pwsh", "powershell", "cmd"]);

export function parseAgentTerminals(herdrLsData) {
  const out = [];
  const spaces = Array.isArray(herdrLsData?.spaces) ? herdrLsData.spaces : [];
  for (const sp of spaces) {
    if (!sp || typeof sp !== "object") continue;
    for (const tb of sp.tabs ?? []) {
      if (!tb || typeof tb !== "object") continue;
      for (const tm of tb.terminals ?? []) {
        if (!tm?.terminal) continue;
        const appName = String(tm.app || "shell");
        out.push({
          terminal: String(tm.terminal),
          spaceId: sp.id || "",
          spaceName: sp.name || sp.folder || "Workspace",
          spaceActive: Boolean(sp.active),
          tabId: tb.id || "",
          tabName: tb.name || "Tab",
          tabActive: Boolean(tb.active),
          app: appName,
          isAgent: Boolean(tm.app && !SHELL_APPS.has(appName.toLowerCase())),
          status: tm.status || "idle",
          machine: sp.machine || null,
          label: `[${sp.name || "Space"}] ${tb.name || tm.terminal} (${appName})`,
        });
      }
    }
  }
  out.sort((a, b) => {
    const score = (x) => (x.spaceActive ? 8 : 0) + (x.isAgent ? 4 : 0) + (x.tabActive ? 2 : 0);
    return score(b) - score(a);
  });
  return out;
}

export function discoverDbRoots(homeDir) {
  const h = String(homeDir ?? "").replace(/\/+$/, "");
  if (!h) return [];
  return [
    `${h}/Library/Application Support`,
    `${h}/.local/share`,
    `${h}/.config`,
  ];
}

export const WEB_OPEN_POLICIES = ["builtin", "split", "external"];
export const WEB_VIEWPORT_PRESETS = ["auto", "zoom-110", "zoom-125"];

export function normalizeWebPrefs(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const openPolicy = WEB_OPEN_POLICIES.includes(r.openPolicy) ? r.openPolicy : "builtin";
  const viewportPreset = WEB_VIEWPORT_PRESETS.includes(r.viewportPreset) ? r.viewportPreset : "auto";
  const layoutFix = r.layoutFix !== false;
  return { openPolicy, viewportPreset, layoutFix };
}
