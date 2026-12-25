// Finds the links in a text, and makes those of a Markdown document clickable.
// No nested quantifiers: linear time also on hostile input, as QuickJS stops a mod after 50 ms.
import { DOCVIEW_EXT, EXTERNAL_ONLY_EXT, HTML_EXT, isValidWwwHost, parseLinkPlace, validIpv4Port } from "./link-target.js";

const KNOWN_TEXT_EXT = /\.(?:md|markdown|mdx|txt|log|json|jsonc|jsonl|ya?ml|toml|ini|cfg|conf|env|xml|css|scss|less|sass|js|mjs|cjs|jsx|ts|mts|cts|tsx|py|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|cxx|hpp|cs|php|sh|bash|zsh|fish|ps1|bat|sql|graphql|gql|vue|svelte|astro|lua|r|dart|ex|exs|erl|hs|ml|mli|clj|scala|zig|nim|proto|tf|tfvars|hcl|cmake|gradle|mk|tex|rst|adoc|org|diff|patch|plist|xcconfig|pbxproj|lock)$/i;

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
    if (marker) {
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
