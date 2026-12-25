// Pure, strict O(N) URL/document link scanner, Markdown autolinker, and target router.
// Shared byte-identically across editor-links, file-editor, docview, and git-panel (RC2).
// Zero nested-quantifier regexes: guaranteed linear-time even on adversarial inputs (QuickJS 50ms safe).
import { psQuote } from "./platform-runtime.js";

export const DOCVIEW_EXT = /\.(docx?|docm|dotx?|rtf|odt|xlsx?|xlsm|xlsb|ods|pptx?|pptm|ppsx?|odp|hwp|hwpx|hml|csv|tsv|pdf|png|jpe?g|gif|webp|svg|bmp|ico|icns|hei[cf]|avif|tiff?)$/i;
export const HTML_EXT = /\.html?$/i;
export const EXTERNAL_ONLY_EXT = /\.(psd|sketch|fig|ai|xd|indd|blend|key|pages|numbers|epub|zip|tar|gz|tgz|bz2|xz|zst|7z|rar|dmg|pkg|iso|exe|dll|so|dylib|apk|ipa|a|o|class|jar|wasm|pyc|woff2?|ttf|otf|eot|mp3|mp4|m4a|mov|avi|mkv|webm|wav|flac|ogg|sqlite3?|db)$/i;

const KNOWN_TEXT_EXT = /\.(?:md|markdown|mdx|txt|log|json|jsonc|jsonl|ya?ml|toml|ini|cfg|conf|env|xml|css|scss|less|sass|js|mjs|cjs|jsx|ts|mts|cts|tsx|py|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|cxx|hpp|cs|php|sh|bash|zsh|fish|ps1|bat|sql|graphql|gql|vue|svelte|astro|lua|r|dart|ex|exs|erl|hs|ml|mli|clj|scala|zig|nim|proto|tf|tfvars|hcl|cmake|gradle|mk|tex|rst|adoc|org|diff|patch|plist|xcconfig|pbxproj|lock)$/i;

const ANCHOR = /#L(\d+)(?:-L?\d+)?$/;
const RANGE = /:(\d+)-L?\d+$/;
const PLACE = /(?::(\d+)(?::(\d+))?|\((\d+)(?:,\s*(\d+))?\)):?$/;
const count = (n) => (Number(n) > 0 ? Number(n) : null);

export const isExternalOnlyFile = (p) => EXTERNAL_ONLY_EXT.test(String(p ?? ""));

export function parseLinkPlace(raw) {
  let text = String(raw ?? "");
  if (text.endsWith(".")) text = text.slice(0, -1);
  const lines = ANCHOR.exec(text) ?? RANGE.exec(text);
  if (lines) return { line: count(lines[1]), col: null, rest: text.slice(0, lines.index) };
  const m = PLACE.exec(text);
  if (!m) return { line: null, col: null, rest: text };
  return { line: count(m[1] ?? m[3]), col: count(m[2] ?? m[4]), rest: text.slice(0, m.index) };
}

export function normalizePosixPath(p) {
  const raw = String(p ?? "");
  if (!raw) return "";
  const winDrive = /^[a-zA-Z]:[\\/]/.test(raw);
  const s = winDrive ? raw.replace(/\\/g, "/") : raw;
  const drive = winDrive ? s.slice(0, 2) : "";
  const rest = winDrive ? s.slice(2) : s;
  const abs = rest.startsWith("/");
  const out = [];
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!abs) out.push("..");
    } else {
      out.push(seg);
    }
  }
  return `${drive}${abs ? "/" : ""}${out.join("/")}`;
}

function parentDir(filePath) {
  const s = String(filePath ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = s.lastIndexOf("/");
  if (idx > 0) {
    const out = s.slice(0, idx);
    return /^[a-zA-Z]:$/.test(out) ? `${out}/` : out;
  }
  return idx === 0 ? "/" : "";
}

function validIpv4Port(hostPort) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{2,5})(?:$|[/?#])/.exec(hostPort);
  if (!m) return false;
  for (let i = 1; i <= 4; i++) if (Number(m[i]) > 255) return false;
  const port = Number(m[5]);
  return port >= 1 && port <= 65535;
}

function isValidWwwHost(s) {
  if (s.length < 7 || !/^www\./i.test(s)) return false;
  let end = s.length;
  for (let i = 4; i < s.length; i++) {
    const ch = s[i];
    if (ch === "/" || ch === "?" || ch === "#") { end = i; break; }
  }
  const host = s.slice(4, end);
  if (!host || !host.includes(".")) return false;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  for (let i = 0; i < labels.length; i++) {
    const lb = labels[i];
    if (!lb || !/^[a-z0-9-]+$/i.test(lb)) return false;
  }
  return true;
}

function decodeFileUri(rest) {
  let body = rest.replace(/^file:\/\//i, "");
  if (/^localhost\//i.test(body)) body = body.slice("localhost".length);
  const cut = body.search(/[?#]/);
  if (cut >= 0) body = body.slice(0, cut);
  try { body = decodeURIComponent(body); } catch {}
  if (/^\/[a-zA-Z]:[\\/]/.test(body)) body = body.slice(1);
  return body.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(body) ? normalizePosixPath(body) : "";
}

function classifyPath(path, { line = null, col = null, machine = null } = {}) {
  if (!path) return { kind: "noop" };
  if (EXTERNAL_ONLY_EXT.test(path)) return { kind: "external-file", path };
  if (!line && DOCVIEW_EXT.test(path)) return { kind: "docview", path };
  if (!line && HTML_EXT.test(path) && !machine) return { kind: "html", path };
  return { kind: "editor", path, line, col };
}

export function classifyTarget(raw, { cwd = "", baseFile = "", machine = null, home = "" } = {}) {
  let s = String(raw ?? "").trim();
  if (s.startsWith("<") && s.endsWith(">")) s = s.slice(1, -1).trim();
  if (!s || s.startsWith("#")) return { kind: "noop" };

  if (/^https?:\/\//i.test(s)) return { kind: "web", url: s };
  if (isValidWwwHost(s)) return { kind: "web", url: `https://${s}` };
  if (/^localhost:\d{2,5}(?:[/?#].*)?$/i.test(s)) return { kind: "web", url: `http://${s}` };
  if (validIpv4Port(s)) return { kind: "web", url: `http://${s}` };

  if (/^file:\/\//i.test(s)) {
    const place = parseLinkPlace(s);
    const p = decodeFileUri(place.rest);
    return classifyPath(p, { line: place.line, col: place.col, machine });
  }

  const place = parseLinkPlace(s);
  // app.js:12 is a line of a file, not an address with the scheme "app.js".
  const lineOf = isKnownPath(place.rest) && !place.rest.includes(":");
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[a-z]:[\\/]/i.test(s) && !lineOf) {
    return { kind: "external-url", url: s };
  }

  let rest = place.rest;
  const q = rest.search(/[?#]/);
  if (q >= 0) rest = rest.slice(0, q);
  try { rest = decodeURIComponent(rest); } catch {}
  if (!rest) return { kind: "noop" };

  let resolved = "";
  if (rest === "~" || rest.startsWith("~/") || rest.startsWith("~\\")) {
    const inferredHome = String(home || "").replace(/\\/g, "/").replace(/\/+$/, "")
      || /^(\/(?:Users|home)\/[^/]+|[a-zA-Z]:\/Users\/[^/]+)/.exec(String(baseFile || cwd || "").replace(/\\/g, "/"))?.[1]
      || "";
    if (!inferredHome) return { kind: "noop" };
    resolved = normalizePosixPath(rest === "~" ? inferredHome : `${inferredHome}${rest.slice(1).replace(/\\/g, "/")}`);
  } else if (rest.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(rest)) {
    resolved = normalizePosixPath(rest);
  } else {
    const baseDir = parentDir(baseFile) || String(cwd ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (!baseDir) return { kind: "noop" };
    resolved = normalizePosixPath(`${baseDir}/${rest.replace(/\\/g, "/")}`);
  }
  return classifyPath(resolved, { line: place.line, col: place.col, machine });
}

const TRAILING_PUNCT = new Set([".", ",", ":", ";", "!", "?", "*"]);
function trimTrailingPunctEnd(s, end) {
  while (end > 0 && TRAILING_PUNCT.has(s[end - 1])) end--;
  return end;
}

function trimBalanced(token) {
  let end = trimTrailingPunctEnd(token, token.length);
  const balance = { ")": 0, "]": 0, "}": 0 };
  const closes = { "(": ")", "[": "]", "{": "}" };
  let hasClose = false;
  for (let i = 0; i < end; i++) {
    const ch = token[i];
    if (Object.hasOwn(balance, ch)) { balance[ch]--; hasClose = true; }
    else if (Object.hasOwn(closes, ch)) balance[closes[ch]]++;
  }
  if (hasClose) {
    while (end > 0 && balance[token[end - 1]] < 0) {
      balance[token[end - 1]]++;
      end = trimTrailingPunctEnd(token, end - 1);
    }
  }
  return end === token.length ? token : token.slice(0, end);
}

const isKnownPath = (p) => DOCVIEW_EXT.test(p) || HTML_EXT.test(p) || EXTERNAL_ONLY_EXT.test(p) || KNOWN_TEXT_EXT.test(p);

function isTokenDelim(ch) {
  const c = ch.charCodeAt(0);
  return c <= 32 || ch === "<" || ch === ">" || ch === '"' || ch === "'" || ch === "`";
}

function isLeadWrap(ch) {
  return ch === "(" || ch === "[" || ch === "{" || ch === "," || ch === ";" || ch === "（" || ch === "【" || ch === "《" || ch === "「" || ch === "『";
}

function classifyScannedToken(raw) {
  if (!raw || raw.length < 4) return null;
  const c0 = raw.charCodeAt(0);
  // https:// or http://
  if ((c0 === 104 || c0 === 72) && /^https?:\/\//i.test(raw)) {
    if (!/^https?:\/\/(?:\[[0-9a-f:.]+\]|[^/?#()[\]{}\\]+)/i.test(raw)) return null;
    return raw;
  }
  // file://
  if ((c0 === 102 || c0 === 70) && /^file:\/\//i.test(raw)) {
    if (!/^file:\/\/(?:localhost)?\/[^\s]+/i.test(raw)) return null;
    return raw;
  }
  // www.<domain>
  if ((c0 === 119 || c0 === 87) && isValidWwwHost(raw)) {
    return `https://${raw}`;
  }
  // localhost:<port>
  if ((c0 === 108 || c0 === 76) && /^localhost:\d{2,5}(?:$|[/?#])/i.test(raw)) {
    const port = Number(/^localhost:(\d+)/i.exec(raw)?.[1]);
    if (!(port >= 1 && port <= 65535)) return null;
    return `http://${raw}`;
  }
  // IPv4:<port>
  if (c0 >= 48 && c0 <= 57 && validIpv4Port(raw)) {
    return `http://${raw}`;
  }
  // Standalone local absolute path /dir/file.ext
  if (c0 === 47 /* '/' */ && raw.indexOf("/", 1) > 0 && !/[()[\]{}]/.test(raw)) {
    const place = parseLinkPlace(raw);
    if (!isKnownPath(place.rest)) return null;
    const suffix = raw.slice(place.rest.length);
    return `file://${encodeURI(place.rest)}${suffix}`;
  }
  // Standalone home-relative path ~/dir/file.ext
  if (c0 === 126 /* '~' */ && raw.startsWith("~/") && raw.length > 3 && !/[()[\]{}]/.test(raw)) {
    const place = parseLinkPlace(raw);
    if (!isKnownPath(place.rest)) return null;
    return raw;
  }
  return null;
}

// Strict O(N) single-pass link scanner: visits every char at most twice, zero regex backtracking.
export function* scanLinks(text) {
  const src = String(text ?? "");
  const len = src.length;
  if (!len) return;
  let i = 0;
  while (i < len) {
    while (i < len && isTokenDelim(src[i])) i++;
    if (i >= len) break;
    const tokStart = i;
    while (i < len && !isTokenDelim(src[i])) i++;
    const tokEnd = i;

    let start = tokStart;
    while (start < tokEnd && isLeadWrap(src[start])) start++;
    if (start >= tokEnd) continue;

    let candidate = src.slice(start, tokEnd);
    // Handle embedded scheme after prefix like `url=https://...` or `foo(https://...)`
    if (!/^(?:https?|file):\/\//i.test(candidate)) {
      const idx = candidate.indexOf("://");
      if (idx >= 4) {
        const prefix = candidate.slice(0, idx).toLowerCase();
        let schemeLen = 0;
        if (prefix.endsWith("https")) schemeLen = 5;
        else if (prefix.endsWith("http") || prefix.endsWith("file")) schemeLen = 4;
        if (schemeLen > 0) {
          const schemeAt = idx - schemeLen;
          if (schemeAt === 0 || !/[a-z0-9_]/i.test(candidate[schemeAt - 1])) {
            start += schemeAt;
            candidate = candidate.slice(schemeAt);
          }
        }
      }
    }

    const raw = trimBalanced(candidate);
    if (!raw) continue;
    const url = classifyScannedToken(raw);
    if (!url) continue;
    yield { raw, url, start, end: start + raw.length };
  }
}

// Strict O(N) deterministic scanner for protected Markdown spans:
// inline backticks (pre-indexed by run length), <autolinks>, and [label](dest "title") / [label][ref] / [label].
// Zero nested-quantifier regexes & monotonic failure cursors -> mathematically O(N) on all inputs.
function findProtectedSpans(line) {
  const spans = [];
  const n = line.length;
  // Pre-index all backtick runs by exact length in a single O(N) pass so varying unclosed runs never rescan.
  let tickPosByLen = null;
  let tickCursorByLen = null;
  if (line.includes("`")) {
    tickPosByLen = new Map();
    tickCursorByLen = new Map();
    let p = 0;
    while (p < n) {
      if (line[p] === "`") {
        let run = 1;
        while (p + run < n && line[p + run] === "`") run++;
        let arr = tickPosByLen.get(run);
        if (!arr) { arr = []; tickPosByLen.set(run, arr); }
        arr.push(p);
        p += run;
      } else {
        p++;
      }
    }
  }
  const matchBacktickFrom = (start) => {
    let ticks = 1;
    while (start + ticks < n && line[start + ticks] === "`") ticks++;
    const list = tickPosByLen?.get(ticks);
    if (!list) return { found: -1, ticks };
    let c = tickCursorByLen.get(ticks) || 0;
    while (c < list.length && list[c] <= start) c++;
    tickCursorByLen.set(ticks, c);
    return c < list.length ? { found: list[c] + ticks, ticks } : { found: -1, ticks };
  };

  let noCloseBracketFrom = n + 1;
  let noCloseDQuoteFrom = n + 1;
  let noCloseSQuoteFrom = n + 1;
  const lastCloseParen = line.lastIndexOf(")");

  // Parse Markdown link `(` dest [ws title] `)` starting at `openIdx` (where line[openIdx] === "(").
  // CommonMark §6.3 caps balanced parens in destination at 32 -> strictly O(1) bail on pathological `(` floods.
  const matchLinkDestAndTitle = (openIdx) => {
    if (openIdx >= lastCloseParen) return -1;
    let k = openIdx + 1;
    while (k < n && (line[k] === " " || line[k] === "\t")) k++;
    if (k >= n) return -1;
    if (line[k] === ")") return k + 1;
    // Destination: either `<...>` or balanced-paren non-whitespace token (depth <= 32).
    if (line[k] === "<") {
      k++;
      while (k < n && line[k] !== ">" && line[k] !== "<" && line[k] !== "\n") {
        if (line[k] === "\\" && k + 1 < n) k += 2;
        else k++;
      }
      if (k >= n || line[k] !== ">") return -1;
      k++;
    } else {
      let depth = 0;
      while (k < n) {
        const c = line[k];
        if (c === "\\" && k + 1 < n) { k += 2; continue; }
        if (c === " " || c === "\t" || c === "\r" || c === "\n") break;
        if (c === "(") {
          depth++;
          if (depth > 32) return -1;
          k++;
        } else if (c === ")") {
          if (depth === 0) return k + 1;
          depth--;
          k++;
        } else {
          k++;
        }
      }
      if (depth !== 0) return -1;
    }
    const wsStart = k;
    while (k < n && (line[k] === " " || line[k] === "\t")) k++;
    if (k >= n) return -1;
    if (line[k] === ")") return k + 1;
    // Optional title requires separating whitespace after destination.
    if (k === wsStart) return -1;
    const q = line[k];
    if (q === '"' || q === "'") {
      const noClose = q === '"' ? noCloseDQuoteFrom : noCloseSQuoteFrom;
      if (k >= noClose) return -1;
      let t = k + 1;
      while (t < n && line[t] !== q) {
        if (line[t] === "\\" && t + 1 < n) t += 2;
        else t++;
      }
      if (t >= n) {
        if (q === '"') noCloseDQuoteFrom = Math.min(noCloseDQuoteFrom, k);
        else noCloseSQuoteFrom = Math.min(noCloseSQuoteFrom, k);
        return -1;
      }
      k = t + 1;
    } else if (q === "(") {
      let t = k + 1;
      let tDepth = 1;
      while (t < n && tDepth > 0) {
        if (line[t] === "\\" && t + 1 < n) { t += 2; continue; }
        if (line[t] === "(") { tDepth++; if (tDepth > 32) return -1; }
        else if (line[t] === ")") tDepth--;
        t++;
      }
      if (tDepth !== 0) return -1;
      k = t;
    } else {
      return -1;
    }
    while (k < n && (line[k] === " " || line[k] === "\t")) k++;
    return k < n && line[k] === ")" ? k + 1 : -1;
  };

  let i = 0;
  while (i < n) {
    const ch = line[i];
    if (ch === "`") {
      const { found, ticks } = matchBacktickFrom(i);
      if (found > 0) {
        spans.push([i, found]);
        i = found;
      } else {
        i += ticks;
      }
    } else if (ch === "<") {
      let j = i + 1;
      while (j < n && line[j] !== ">" && line[j] !== "<") j++;
      if (j < n && line[j] === ">") {
        spans.push([i, j + 1]);
        i = j + 1;
      } else {
        i = j;
      }
    } else if (ch === "[") {
      let j = i + 1;
      while (j < n && line[j] !== "]" && line[j] !== "[") {
        if (line[j] === "\\" && j + 1 < n) {
          j += 2;
        } else if (line[j] === "`") {
          const { found, ticks } = matchBacktickFrom(j);
          j = found > 0 ? found : j + ticks;
        } else {
          j++;
        }
      }
      if (j < n && line[j] === "]") {
        let end = j + 1;
        if (end < n && line[end] === "(") {
          const matchedEnd = matchLinkDestAndTitle(end);
          if (matchedEnd > 0) end = matchedEnd;
        } else if (end < n && line[end] === "[" && end < noCloseBracketFrom) {
          let k = end + 1;
          while (k < n && line[k] !== "]" && line[k] !== "[") k++;
          if (k < n && line[k] === "]") end = k + 1;
          else if (k === n) noCloseBracketFrom = end;
        }
        spans.push([i, end]);
        i = end;
      } else {
        i = j;
      }
    } else {
      i++;
    }
  }
  return spans;
}

const MAX_AUTOLINK_DOC = 400000;
const MAX_AUTOLINK_LINE = 16384;

export function autolinkMarkdown(text) {
  const src = String(text ?? "");
  if (!src || src.length > MAX_AUTOLINK_DOC) return null;
  if (!src.includes("://") && !src.includes("www.") && !src.includes("WWW.") && !src.includes(":") && !src.includes("/")) return null;
  const edits = []; // { pos, str }
  let fence = null, offset = 0;
  for (const line of src.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    // A line like ```npm i``` is code in a line, not the start of a block.
    if (marker && (fence || marker[1][0] === "~" || !line.includes("`", marker[0].length))) {
      const mark = marker[1];
      if (!fence) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length && !line.slice(marker[0].length).trim()) fence = null;
    } else if (!fence && line.length <= MAX_AUTOLINK_LINE && !/^(?: {4}|\t|\s*\[[^\]]+\]:)/.test(line)) {
      const spans = findProtectedSpans(line);
      let sIdx = 0;
      for (const { raw, url, start, end } of scanLinks(line)) {
        while (sIdx < spans.length && spans[sIdx][1] <= start) sIdx++;
        if (sIdx < spans.length && spans[sIdx][0] < end && spans[sIdx][1] > start) continue;
        let prior = start;
        while (prior && (line[prior - 1] === " " || line[prior - 1] === "\t")) prior--;
        if (line.slice(prior - 2, prior) === "](" || raw.includes("\\") || url.includes("\\")) continue;
        if (raw === url && /^(?:https?|file):\/\//i.test(raw)) {
          edits.push({ pos: offset + start, str: "<" }, { pos: offset + end, str: ">" });
        } else {
          edits.push({ pos: offset + start, str: "[" }, { pos: offset + end, str: `](${url})` });
        }
      }
    }
    offset += line.length;
  }
  if (!edits.length) return null;

  const chunks = [];
  const srcPos = [];
  const cumAfter = [];
  const outStart = [];
  const outEnd = [];
  let at = 0, cum = 0;
  for (let i = 0; i < edits.length; i++) {
    const e = edits[i];
    chunks.push(src.slice(at, e.pos), e.str);
    at = e.pos;
    const os = e.pos + cum;
    cum += e.str.length;
    srcPos.push(e.pos);
    cumAfter.push(cum);
    outStart.push(os);
    outEnd.push(os + e.str.length);
  }
  chunks.push(src.slice(at));

  const upperBound = (arr, target) => {
    let lo = 0, hi = arr.length;
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (arr[m] <= target) lo = m + 1; else hi = m;
    }
    return lo;
  };
  const lowerBound = (arr, target) => {
    let lo = 0, hi = arr.length;
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (arr[m] < target) lo = m + 1; else hi = m;
    }
    return lo;
  };

  return {
    text: chunks.join(""),
    start(pos) {
      const idx = upperBound(srcPos, pos);
      return pos + (idx > 0 ? cumAfter[idx - 1] : 0);
    },
    end(pos) {
      const idx = lowerBound(srcPos, pos);
      return pos + (idx > 0 ? cumAfter[idx - 1] : 0);
    },
    source(outPos) {
      const idx = upperBound(outStart, outPos);
      if (idx === 0) return outPos;
      const k = idx - 1;
      if (outPos < outEnd[k]) return srcPos[k];
      return outPos - cumAfter[k];
    },
  };
}

export const WEB_OPEN_POLICIES = ["builtin", "split", "external"];
export const WEB_VIEWPORT_PRESETS = ["auto", "zoom-110", "zoom-125"];

export function isLocalOrLanUrl(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return false;
  if (s.startsWith("/") || s.startsWith("~/") || s.startsWith("file://") || /^[a-zA-Z]:[\\/]/.test(s)) return true;
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `http://${s}`);
    const h = u.hostname.toLowerCase();
    return h === "localhost"
      || h === "127.0.0.1"
      || h === "::1"
      || h === "[::1]"
      || h === "0.0.0.0"
      || h.endsWith(".local")
      || /^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)
      || /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
      || /^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(h);
  } catch {
    return false;
  }
}

export function normalizeWebPrefs(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const openPolicy = WEB_OPEN_POLICIES.includes(r.openPolicy) ? r.openPolicy : "builtin";
  const viewportPreset = WEB_VIEWPORT_PRESETS.includes(r.viewportPreset) ? r.viewportPreset : "auto";
  const layoutFix = r.layoutFix !== false;
  return { openPolicy, viewportPreset, layoutFix };
}

export function resolveWebOpenRoute({ kind = "web", target = "", policy = "builtin" } = {}) {
  const p = WEB_OPEN_POLICIES.includes(policy) ? policy : "builtin";
  if (p === "external") return "external";
  if (p === "split") {
    if (kind === "html") return "builtin";
    return isLocalOrLanUrl(target) ? "builtin" : "external";
  }
  return "builtin";
}

export function formatExternalBrowserLabel(browserCfg) {
  if (!browserCfg || browserCfg === "system" || browserCfg?.id === "system") return "系统默认浏览器";
  const name = typeof browserCfg === "object" ? String(browserCfg.name ?? "").trim() : "";
  return name || "系统默认浏览器";
}

// Not explorer.exe itself: it ends with 1 also when all went well.
const startProcess = (what) => ({ command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", `Start-Process -FilePath ${what}`] });

export function resolveExternalOpenCommand(target, browserCfg = null, platform = "macos") {
  const t = String(target ?? "").trim();
  const sysCmd = platform === "linux" ? "xdg-open" : platform === "windows" ? "cmd" : "open";
  const cfg = browserCfg && typeof browserCfg === "object" && browserCfg.id !== "system" ? browserCfg : null;
  if (cfg?.bundle && platform === "macos") {
    return {
      command: "sh",
      args: ["-c", 'open -b "$1" "$2" 2>/dev/null || open "$2"', "ext-open", String(cfg.bundle), t],
      configured: true,
      label: formatExternalBrowserLabel(cfg),
    };
  }
  if (cfg?.command) {
    if (platform === "windows") {
      return {
        command: String(cfg.command),
        args: [t],
        configured: true,
        label: formatExternalBrowserLabel(cfg),
      };
    }
    const fallback = platform === "linux" ? 'xdg-open "$2"' : 'open "$2"';
    return {
      command: "sh",
      args: ["-c", '"$1" "$2" 2>/dev/null || ' + fallback, "ext-open", String(cfg.command), t],
      configured: true,
      label: formatExternalBrowserLabel(cfg),
    };
  }
  if (platform === "windows") {
    return { ...startProcess(psQuote(t)), configured: false, label: "系统默认浏览器" };
  }
  return { command: sysCmd, args: [t], configured: false, label: "系统默认浏览器" };
}

export const TERMINAL_BROWSER_PROBE_SH = 'for p in "$(command -v terminal-browser 2>/dev/null)" /opt/homebrew/bin/terminal-browser /usr/local/bin/terminal-browser; do [ -x "$p" ] && printf "%s" "$p" && exit 0; done; exit 1';

let cachedTbBin;
export async function findTerminalBrowser(execFn, platform = "macos") {
  if (platform === "windows" || platform === "win32") return null;
  if (cachedTbBin !== undefined) return cachedTbBin;
  const r = await execFn("sh", ["-c", TERMINAL_BROWSER_PROBE_SH], { timeout: 2000 }).catch(() => null);
  cachedTbBin = r?.code === 0 && r.stdout?.trim() ? r.stdout.trim() : null;
  return cachedTbBin;
}

export const WEB_ENGINES = ["auto", "native", "terminal-browser", "external"];

export function normalizeWebEngine(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  return WEB_ENGINES.includes(s) ? s : "auto";
}

export function resolveBuiltinWebEngine({
  platform = "macos",
  enginePref = "auto",
  hasNativeWebView = false,
  hasTerminalBrowser = false,
} = {}) {
  const pref = normalizeWebEngine(enginePref);
  if (pref === "external") return "external";
  if (pref === "terminal-browser") return hasTerminalBrowser ? "terminal-browser" : "external";
  if (platform === "macos" && hasNativeWebView) return "web-viewer";
  if (hasTerminalBrowser) return "terminal-browser";
  return "external";
}

let cachedNativeWv;
export async function findNativeWebView(execFn, appHomePath = "") {
  if (cachedNativeWv !== undefined) return cachedNativeWv;
  if (!appHomePath) { cachedNativeWv = null; return null; }
  const bin = `${String(appHomePath).replace(/\/+$/, "")}/data/web-viewer/herdr-webview`;
  const src = `${String(appHomePath).replace(/\/+$/, "")}/mods/web-viewer/native/herdr-webview.swift`;
  const r = await execFn(
    "sh",
    ["-c", 'if [ -x "$1" ]; then printf "%s" "$1"; exit 0; fi; if [ -f "$2" ] && (command -v swiftc >/dev/null 2>&1 || [ -x /usr/bin/swiftc ]); then printf "%s" "$1"; exit 0; fi; exit 1', "wv-probe", bin, src],
    { timeout: 2000 },
  ).catch(() => null);
  cachedNativeWv = r?.code === 0 && r.stdout?.trim() ? r.stdout.trim() : null;
  return cachedNativeWv;
}

export async function openBuiltinWebOrHtml({
  kind = "web",
  target = "",
  name = "",
  space = null,
  key = "",
  exec,
  run,
  setShared,
  shared,
  appHome = "",
  platform = "macos",
  props: more = {},
} = {}) {
  const openExt = async () => {
    const cmd = resolveExternalOpenCommand(target, shared("web.externalBrowser"), platform);
    const r = await exec(cmd.command, cmd.args, { timeout: 5000 }).catch(() => null);
    return r?.code === 0 ? "external" : "failed";
  };
  if (resolveWebOpenRoute({ kind, target, policy: shared("web.openPolicy") }) === "external") {
    return openExt();
  }
  const mapKey = kind === "web" ? "herdr.webTabs" : "herdr.fileTabs";
  const pendingKey = kind === "web" ? "herdr.pendingWebTab" : "herdr.pendingHtmlTab";
  const existing = key ? shared(mapKey)?.[key] : null;
  if (existing && space?.tabs?.some((t) => t.id === existing)) {
    run("tab.select", { id: existing });
    return "reused";
  }
  const enginePref = normalizeWebEngine(shared("web.engine"));
  let nativeBin = null;
  let tbBin = null;
  if (platform === "macos" && (enginePref === "auto" || enginePref === "native")) {
    nativeBin = await findNativeWebView(exec, appHome);
  }
  if (!nativeBin && (enginePref === "terminal-browser" || enginePref === "auto" || enginePref === "native")) {
    tbBin = await findTerminalBrowser(exec, platform);
  }
  const chosen = resolveBuiltinWebEngine({
    platform,
    enginePref,
    hasNativeWebView: Boolean(nativeBin),
    hasTerminalBrowser: Boolean(tbBin),
  });
  if (chosen === "external") return openExt();
  const before = (space?.tabs ?? []).map((t) => t.id);
  const pendingPayload = kind === "web"
    ? { space: space?.id, key, name, url: target, before, at: Date.now() }
    : { space: space?.id, key, name, path: target, before, at: Date.now() };
  if (key) setShared(pendingKey, pendingPayload);
  if (chosen === "web-viewer") {
    const props = { ...more, ...(kind === "web" ? { url: target } : { file: target }) };
    // Speculative 0ms preload before tab.new spawns the new QuickJS VM (uses warm shared daemon if available)
    const wd = shared("web.daemon");
    if (wd?.port && wd?.token && typeof fetch === "function") {
      const req = fetch(`http://127.0.0.1:${wd.port}/preload`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-webview-token": String(wd.token) },
        body: JSON.stringify(props),
      });
      req.catch(() => {});
      Promise.race([req, Promise.resolve()]).catch(() => {});
    }
    run("tab.new", { name, space: space?.id, mod: "web-viewer", props });
    return "web-viewer";
  }
  run("tab.new", {
    name,
    space: space?.id,
    argv: ["/usr/bin/env", "TERMINAL_BROWSER_NO_TELEMETRY=1", tbBin, "open", target],
  });
  return "terminal-browser";
}

export function revealInFinderLabel(platform = "macos") {
  if (platform === "windows") return "Show in File Explorer";
  if (platform === "linux") return "Show in File Manager";
  return "Reveal in Finder";
}

export function resolveRevealInFinderCommand(filePath, platform = "macos") {
  let raw = typeof filePath === "string" ? filePath.trim() : "";
  if (!raw || /[\0\r\n]/.test(raw)) return null;
  if (/^file:\/\//i.test(raw)) {
    const stripped = raw.replace(/^file:\/\/(?:localhost)?/i, "");
    try { raw = decodeURIComponent(stripped); } catch { raw = stripped; }
    raw = raw.trim();
    if (!raw || /[\0\r\n]/.test(raw)) return null;
  }
  if (raw.startsWith("-")) return null;
  if (platform === "windows") {
    const winPath = raw.replace(/\//g, "\\");
    if (/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+\\?)$/i.test(winPath)) {
      return startProcess(psQuote(winPath));
    }
    return startProcess(`'explorer.exe' -ArgumentList ${psQuote(`/select,"${winPath}"`)}`);
  }
  if (platform === "linux") {
    const clean = raw.replace(/\/+$/, "");
    const slash = clean.lastIndexOf("/");
    const dir = slash > 0 ? clean.slice(0, slash) : "/";
    return { command: "xdg-open", args: [dir] };
  }
  return { command: "open", args: ["-R", raw] };
}

// The starts of the web view host by all mods, kept in shared("web.starts"). One that macOS refuses, or that a page ends
// at once, is started five times. After that only the person starts another. One that ran for a minute counts no more.
export const HOST_GAVE_UP = "网页引擎试了几次都没能启动，已停止自动重试。点「重试」再试；还不行就用外部浏览器打开，并重新安装 Workbench。";
export function countHostStart(starts, now = Date.now()) {
  const at = starts?.up && now - starts.at.at(-1) > 60000 ? [] : starts?.at ?? [];
  if (at.length >= 5) throw new Error(HOST_GAVE_UP);
  return { at: [...at, now] };
}

// The widths of a page, as the host names them.
export const WIDTH_NAMES = { "": "全宽", phone: "手机", tablet: "平板", desktop: "桌面" };
