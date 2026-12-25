// What a link points at: a file with its line, a document, a web page or an app's file.
// Linear time also on hostile input: QuickJS stops a mod after 50 ms.

export const DOCVIEW_EXT = /\.(docx?|docm|dotx?|rtf|odt|xlsx?|xlsm|xlsb|ods|pptx?|pptm|ppsx?|odp|hwp|hwpx|hml|csv|tsv|pdf|png|jpe?g|gif|webp|svg|bmp|ico|icns|hei[cf]|avif|tiff?)$/i;
export const HTML_EXT = /\.html?$/i;
export const EXTERNAL_ONLY_EXT = /\.(psd|sketch|fig|ai|xd|indd|blend|key|pages|numbers|epub|zip|tar|gz|tgz|bz2|xz|zst|7z|rar|dmg|pkg|iso|exe|dll|so|dylib|apk|ipa|a|o|class|jar|wasm|pyc|woff2?|ttf|otf|eot|mp3|mp4|m4a|mov|avi|mkv|webm|wav|flac|ogg|sqlite3?|db)$/i;
const KNOWN_TEXT_EXT = /\.(?:md|markdown|mdx|txt|log|json|jsonc|jsonl|ya?ml|toml|ini|cfg|conf|env|xml|css|scss|less|sass|js|mjs|cjs|jsx|ts|mts|cts|tsx|py|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|cxx|hpp|cs|php|sh|bash|zsh|fish|ps1|bat|sql|graphql|gql|vue|svelte|astro|lua|r|dart|ex|exs|erl|hs|ml|mli|clj|scala|zig|nim|proto|tf|tfvars|hcl|cmake|gradle|mk|tex|rst|adoc|org|diff|patch|plist|xcconfig|pbxproj|lock)$/i;

export const isKnownPath = (p) => DOCVIEW_EXT.test(p) || HTML_EXT.test(p) || EXTERNAL_ONLY_EXT.test(p) || KNOWN_TEXT_EXT.test(p);

const ANCHOR = /#L(\d+)(?:-L?\d+)?$/;
const RANGE = /:(\d+)-L?\d+$/;
const PLACE = /(?::(\d+)(?::(\d+))?|\((\d+)(?:,\s*(\d+))?\)):?$/;
const count = (n) => (Number(n) > 0 ? Number(n) : null);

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

export function validIpv4Port(hostPort) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{2,5})(?:$|[/?#])/.exec(hostPort);
  if (!m) return false;
  for (let i = 1; i <= 4; i++) if (Number(m[i]) > 255) return false;
  const port = Number(m[5]);
  return port >= 1 && port <= 65535;
}

export function isValidWwwHost(s) {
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
