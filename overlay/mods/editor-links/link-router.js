// Pure, zero-dependency URL/document link scanner, Markdown autolinker, and target router.
// Shared byte-identically across editor-links, file-editor, docview, and git-panel (RC2).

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
  const s = String(p ?? "");
  if (!s) return "";
  const abs = s.startsWith("/");
  const out = [];
  for (const seg of s.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!abs) out.push("..");
    } else {
      out.push(seg);
    }
  }
  return (abs ? "/" : "") + out.join("/");
}

function parentDir(filePath) {
  const s = String(filePath ?? "").replace(/\/+$/, "");
  const idx = s.lastIndexOf("/");
  return idx > 0 ? s.slice(0, idx) : idx === 0 ? "/" : "";
}

function validIpv4Port(hostPort) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{2,5})/.exec(hostPort);
  if (!m) return false;
  for (let i = 1; i <= 4; i++) if (Number(m[i]) > 255) return false;
  const port = Number(m[5]);
  return port >= 1 && port <= 65535;
}

function decodeFileUri(rest) {
  let body = rest.replace(/^file:\/\//i, "");
  if (/^localhost\//i.test(body)) body = body.slice("localhost".length);
  const cut = body.search(/[?#]/);
  if (cut >= 0) body = body.slice(0, cut);
  try { body = decodeURIComponent(body); } catch {}
  return body.startsWith("/") ? normalizePosixPath(body) : "";
}

function classifyPath(path, { line = null, col = null, machine = null } = {}) {
  if (!path) return { kind: "noop" };
  if (EXTERNAL_ONLY_EXT.test(path)) return { kind: "external-file", path };
  if (!line && DOCVIEW_EXT.test(path)) return { kind: "docview", path };
  if (!line && HTML_EXT.test(path) && !machine) return { kind: "html", path };
  return { kind: "editor", path, line, col };
}

export function classifyTarget(raw, { cwd = "", baseFile = "", machine = null } = {}) {
  let s = String(raw ?? "").trim();
  if (s.startsWith("<") && s.endsWith(">")) s = s.slice(1, -1).trim();
  if (!s || s.startsWith("#")) return { kind: "noop" };

  if (/^https?:\/\//i.test(s)) return { kind: "web", url: s };
  if (/^www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+/i.test(s)) return { kind: "web", url: `https://${s}` };
  if (/^localhost:\d{2,5}(?:[/?#].*)?$/i.test(s)) return { kind: "web", url: `http://${s}` };
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}(?:[/?#].*)?$/.test(s) && validIpv4Port(s)) {
    return { kind: "web", url: `http://${s}` };
  }

  if (/^file:\/\//i.test(s)) {
    const place = parseLinkPlace(s);
    const p = decodeFileUri(place.rest);
    return classifyPath(p, { line: place.line, col: place.col, machine });
  }

  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[a-z]:[\\/]/i.test(s)) {
    return { kind: "external-url", url: s };
  }

  const place = parseLinkPlace(s);
  let rest = place.rest;
  const q = rest.search(/[?#]/);
  if (q >= 0) rest = rest.slice(0, q);
  try { rest = decodeURIComponent(rest); } catch {}
  if (!rest) return { kind: "noop" };

  let resolved = "";
  if (rest.startsWith("/")) {
    resolved = normalizePosixPath(rest);
  } else {
    const baseDir = parentDir(baseFile) || String(cwd ?? "").replace(/\/+$/, "");
    if (!baseDir) return { kind: "noop" };
    resolved = normalizePosixPath(`${baseDir}/${rest}`);
  }
  return classifyPath(resolved, { line: place.line, col: place.col, machine });
}

function trimBalanced(token) {
  let s = token.replace(/[.,:;!?*]+$/, "");
  const balance = { ")": 0, "]": 0, "}": 0 };
  const closes = { "(": ")", "[": "]", "{": "}" };
  if (/[)\]}]/.test(s)) {
    for (const ch of s) {
      if (Object.hasOwn(balance, ch)) balance[ch]--;
      else if (Object.hasOwn(closes, ch)) balance[closes[ch]]++;
    }
    while (s.length > 0 && balance[s[s.length - 1]] < 0) {
      balance[s[s.length - 1]]++;
      s = s.slice(0, -1).replace(/[.,:;!?*]+$/, "");
    }
  }
  return s;
}

const LINK_RE = /(?:\b(?:https?|file):\/\/[^\s<>"'`]+)|(?:(?<![\w@/.:-])www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s<>"'`]*)?)|(?:(?<![\w@/.:-])(?:localhost|(?:\d{1,3}\.){3}\d{1,3}):\d{2,5}(?:\/[^\s<>"'`]*)?)|(?:(?<![\w@/.:<=-])\/(?:[^\s<>"'`()[\]{}/]+\/)+[^\s<>"'`()[\]{}/]+\.[a-z0-9]{1,8}(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?)/gi;

const isKnownPath = (p) => DOCVIEW_EXT.test(p) || HTML_EXT.test(p) || EXTERNAL_ONLY_EXT.test(p) || KNOWN_TEXT_EXT.test(p);

export function* scanLinks(text) {
  const src = String(text ?? "");
  if (!src) return;
  for (const match of src.matchAll(LINK_RE)) {
    const raw = trimBalanced(match[0]);
    if (!raw) continue;
    let url = raw;
    if (/^https?:\/\//i.test(raw)) {
      if (!/^https?:\/\/(?:\[[0-9a-f:.]+\]|[^/?#()[\]{}\\]+)/i.test(raw)) continue;
    } else if (/^file:\/\//i.test(raw)) {
      if (!/^file:\/\/(?:localhost)?\/[^\s]+/i.test(raw)) continue;
    } else if (/^www\./i.test(raw)) {
      url = `https://${raw}`;
    } else if (/^localhost:\d+/i.test(raw)) {
      const port = Number(/^localhost:(\d+)/i.exec(raw)?.[1]);
      if (!(port >= 1 && port <= 65535)) continue;
      url = `http://${raw}`;
    } else if (/^\d{1,3}\./.test(raw)) {
      if (!validIpv4Port(raw)) continue;
      url = `http://${raw}`;
    } else if (raw.startsWith("/")) {
      const place = parseLinkPlace(raw);
      if (!isKnownPath(place.rest)) continue;
      const suffix = raw.slice(place.rest.length);
      url = `file://${encodeURI(place.rest)}${suffix}`;
    } else {
      continue;
    }
    yield { raw, url, start: match.index, end: match.index + raw.length };
  }
}

export function autolinkMarkdown(text) {
  const src = String(text ?? "");
  if (!src || !/(?::\/\/|www\.|localhost:|:\d{2,5}|\/[^\s/]+\.[a-z0-9]{1,8})/i.test(src)) return null;
  const edits = []; // { pos, str }
  let fence = null, offset = 0;
  for (const line of src.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (marker) {
      const mark = marker[1];
      if (!fence) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length && !line.slice(marker[0].length).trim()) fence = null;
    } else if (!fence && !/^(?: {4}|\t|\s*\[[^\]]+\]:)/.test(line)) {
      const protectedText = /`+[^`]*`+|<[^<>]*>|\[[^[\]]*\](?:\((?:[^()]|\([^()]*\))*\)|\[[^[\]]*\])?/g;
      let span = protectedText.exec(line);
      for (const { raw, url, start, end } of scanLinks(line)) {
        while (span && span.index + span[0].length <= start) span = protectedText.exec(line);
        if (span && span.index < end && span.index + span[0].length > start) continue;
        let prior = start;
        while (prior && /\s/.test(line[prior - 1])) prior--;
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
