// 1-RTT streaming remote file saver with SHA-256 CAS check + 1-RTT conditional reader & L1/L2 SWR cache.
// Preserves file mode, owner, and symlinks by replacing content in-place after verifying expected SHA-256.
import { createHash, randomBytes } from "crypto";
import { mkdir, readFile, unlink, writeFile } from "fs/promises";
import { appHome, exec, home, readTextFile, window as app } from "herdr";
import { findNodeBin, isWinPlatform } from "./platform-runtime.js";

const PIECE = 30000;
const TIMEOUT = 60000;
export const REMOTE_READ_TIMEOUT_MS = 15000;
const MAX_CACHE_ENTRIES = 64;
const MAX_DISK_CACHE_BYTES = 512 * 1024;

const remoteTextCache = globalThis[Symbol.for("file-editor.remoteTextCache.v1")] instanceof Map
  ? globalThis[Symbol.for("file-editor.remoteTextCache.v1")]
  : (globalThis[Symbol.for("file-editor.remoteTextCache.v1")] = new Map());
const remoteTextInFlight = globalThis[Symbol.for("file-editor.remoteTextInFlight.v1")] instanceof Map
  ? globalThis[Symbol.for("file-editor.remoteTextInFlight.v1")]
  : (globalThis[Symbol.for("file-editor.remoteTextInFlight.v1")] = new Map());
const remoteReadShellCaps = globalThis[Symbol.for("file-editor.remoteShellCaps.v1")] instanceof Map
  ? globalThis[Symbol.for("file-editor.remoteShellCaps.v1")]
  : (globalThis[Symbol.for("file-editor.remoteShellCaps.v1")] = new Map());

// Hot-reload sanitizer: never inherit stranded QuickJS Promises across `herdr-app reload`.
remoteTextInFlight.clear();

const cacheKeyOf = (path, on) => `${on ?? ""}\0${path ?? ""}`;
const diskCacheDir = () => `${appHome()}/data/file-editor/remote-text-cache`;
const diskCachePath = (path, on) => `${diskCacheDir()}/${createHash("sha256").update(cacheKeyOf(path, on)).digest("hex").slice(0, 20)}.json`;

export function withDeadline(promise, ms, sleepFn, label = "remote operation") {
  const p = Promise.resolve(promise);
  if (typeof sleepFn !== "function" || !(ms > 0)) return p;
  p.catch(() => {});
  let settled = false;
  return new Promise((resolve, reject) => {
    p.then(
      (v) => { if (!settled) { settled = true; resolve(v); } },
      (e) => { if (!settled) { settled = true; reject(e); } },
    );
    Promise.resolve(sleepFn(ms)).then(
      () => { if (!settled) { settled = true; reject(new Error(`${label} timed out after ${ms}ms`)); } },
      () => {},
    );
  });
}

export function getCachedRemoteText(path, on) {
  if (!path || !on) return null;
  const k = cacheKeyOf(path, on);
  const hit = remoteTextCache.get(k);
  if (!hit) return null;
  remoteTextCache.delete(k);
  remoteTextCache.set(k, hit);
  return hit;
}

export async function loadCachedRemoteText(path, on) {
  if (!path || !on) return null;
  const l1 = getCachedRemoteText(path, on);
  if (l1) return l1;
  try {
    const raw = JSON.parse(await readFile(diskCachePath(path, on), "utf8"));
    if (raw && raw.v === 1 && typeof raw.text === "string" && raw.path === path && raw.on === on) {
      const entry = {
        text: raw.text,
        stampKey: typeof raw.stampKey === "string" ? raw.stampKey : "",
        size: Number.isFinite(Number(raw.size)) ? Number(raw.size) : raw.text.length,
        savedAt: Number(raw.savedAt) || Date.now(),
      };
      setCachedRemoteText(path, on, entry, { writeDisk: false });
      return entry;
    }
  } catch {}
  return null;
}

export function setCachedRemoteText(path, on, entry, { writeDisk = true } = {}) {
  if (!path || !on || typeof entry?.text !== "string") return;
  const k = cacheKeyOf(path, on);
  const rec = {
    text: entry.text,
    stampKey: typeof entry.stampKey === "string" ? entry.stampKey : "",
    size: Number.isFinite(Number(entry.size)) ? Number(entry.size) : entry.text.length,
    savedAt: Number(entry.savedAt) || Date.now(),
  };
  remoteTextCache.delete(k);
  remoteTextCache.set(k, rec);
  if (remoteTextCache.size > MAX_CACHE_ENTRIES) {
    remoteTextCache.delete(remoteTextCache.keys().next().value);
  }
  if (writeDisk && rec.text.length <= MAX_DISK_CACHE_BYTES) {
    const dir = diskCacheDir();
    mkdir(dir, { recursive: true })
      .then(() => writeFile(diskCachePath(path, on), JSON.stringify({ v: 1, path, on, ...rec }), "utf8"))
      .catch(() => {});
  }
}

export function invalidateRemoteTextCache(path, on) {
  if (!path || !on) return;
  remoteTextCache.delete(cacheKeyOf(path, on));
  unlink(diskCachePath(path, on)).catch(() => {});
}

const READ_FAST_PY = `
import os, sys
p = sys.argv[1]
max_b = int(sys.argv[2])
prev = sys.argv[3]
if not os.path.exists(p) and not os.path.islink(p):
    sys.stdout.write("MISSING\\n")
    sys.exit(0)
if not os.path.isfile(p):
    sys.stderr.write("Not a regular file\\n")
    sys.exit(2)
st = os.stat(p)
stamp = "%d %d %d %d" % (st.st_size, st.st_dev, st.st_ino, getattr(st, "st_mtime_ns", int(st.st_mtime * 1e9)))
if prev and prev == stamp:
    sys.stdout.write("UNCHANGED %d %s\\n" % (st.st_size, stamp))
    sys.exit(0)
if st.st_size > max_b:
    sys.stdout.write("TOOLARGE %d %s\\n" % (st.st_size, stamp))
    sys.exit(0)
with open(p, "rb") as f:
    data = f.read(max_b + 1)
if len(data) > max_b:
    sys.stdout.write("TOOLARGE %d %s\\n" % (len(data), stamp))
    sys.exit(0)
if b"\\x00" in data:
    sys.stdout.write("BINARY %d %s\\n" % (len(data), stamp))
    sys.exit(0)
hdr = ("OK %d %s\\n" % (len(data), stamp)).encode("utf-8")
sys.stdout.buffer.write(hdr)
sys.stdout.buffer.write(data)
`.trim();

export function buildReadFastScript() {
  const pyEscaped = READ_FAST_PY.replace(/'/g, "'\"'\"'");
  return `B=$1; P=$2; MAXB=$3; PREV=$4
printf '\\n%s:RESP\\n' "$B"
if command -v python3 >/dev/null 2>&1; then
  python3 -c '${pyEscaped}' "$P" "$MAXB" "$PREV"
  exit $?
fi
if [ ! -e "$P" ] && [ ! -L "$P" ]; then printf 'MISSING\\n'; exit 0; fi
[ -f "$P" ] || { echo "Not a regular file" >&2; exit 2; }
sys=$(uname)
if [ "$sys" = Darwin ]; then stamp=$(stat -L -f "%z %d %i %.9Fm" "$P" 2>/dev/null)
else stamp=$(stat -Lc "%s %d %i %Y" -- "$P" 2>/dev/null); fi
sz=$(printf '%s' "$stamp" | awk '{print $1}')
if [ -n "$PREV" ] && [ "$PREV" = "$stamp" ]; then printf 'UNCHANGED %s %s\\n' "$sz" "$stamp"; exit 0; fi
if [ -n "$sz" ] && [ "$sz" -gt "$MAXB" ]; then printf 'TOOLARGE %s %s\\n' "$sz" "$stamp"; exit 0; fi
printf 'OK %s %s\\n' "\${sz:-0}" "$stamp"
cat -- "$P"`;
}

export function parseReadFastOutput(stdout, boundary) {
  const text = String(stdout ?? "");
  const marker = `\n${boundary}:RESP\n`;
  const idx = text.indexOf(marker);
  if (idx < 0) return null;
  const payload = text.slice(idx + marker.length);
  const nl = payload.indexOf("\n");
  const header = (nl >= 0 ? payload.slice(0, nl) : payload).trim();
  const body = nl >= 0 ? payload.slice(nl + 1) : "";
  if (header === "MISSING") return { status: "missing", text: null, stampKey: "", size: 0 };
  const sp1 = header.indexOf(" ");
  const tag = sp1 >= 0 ? header.slice(0, sp1) : header;
  const rest = sp1 >= 0 ? header.slice(sp1 + 1) : "";
  const sp2 = rest.indexOf(" ");
  const size = Number(sp2 >= 0 ? rest.slice(0, sp2) : rest) || 0;
  const stampKey = (sp2 >= 0 ? rest.slice(sp2 + 1) : "").trim();
  if (tag === "UNCHANGED") return { status: "unchanged", text: null, stampKey, size };
  if (tag === "TOOLARGE") return { status: "too-large", text: null, stampKey, size };
  if (tag === "BINARY") return { status: "binary", text: null, stampKey, size };
  if (tag === "OK") {
    if (body.includes("\0")) return { status: "binary", text: null, stampKey, size };
    return { status: "ok", text: body, stampKey, size };
  }
  return null;
}

export async function readFast(path, on, {
  prevStamp = "",
  maxBytes = 1048576,
  sleepFn = null,
  timeoutMs = REMOTE_READ_TIMEOUT_MS,
  execFn = exec,
  readTextFallback = readTextFile,
} = {}) {
  const effTimeout = Math.max(2000, Number(timeoutMs) || REMOTE_READ_TIMEOUT_MS);
  if (!on || remoteReadShellCaps.get(on) === "windows") {
    const text = await withDeadline(readTextFallback(path, { on }), effTimeout, sleepFn, `readTextFile (${on || "local"})`);
    if (text === null) return { status: "missing", text: null, stampKey: "", size: 0 };
    if (text.includes("\0")) return { status: "binary", text: null, stampKey: "", size: text.length };
    return { status: "ok", text, stampKey: "", size: text.length };
  }
  const fKey = `${on}\0${path}\0${prevStamp || ""}`;
  const now = Date.now();
  const existing = remoteTextInFlight.get(fKey);
  if (existing && now < existing.deadlineAt) {
    return withDeadline(existing.promise, effTimeout + 1000, sleepFn, `remote read (${on})`);
  }
  if (existing) remoteTextInFlight.delete(fKey);
  const flight = {
    startedAt: now,
    deadlineAt: now + effTimeout + 2000,
    promise: (async () => {
      const boundary = `HERDR_RD_${randomBytes(12).toString("hex")}`;
      let r;
      try {
        r = await withDeadline(
          execFn("sh", ["-c", buildReadFastScript(), "fe-read", boundary, path, String(maxBytes), prevStamp || ""], { on, timeout: effTimeout }),
          effTimeout + 2000,
          sleepFn,
          `remote read (${on})`,
        );
      } catch (e) {
        if (/cannot start sh|program not found/i.test(String(e?.message ?? e))) {
          remoteReadShellCaps.set(on, "windows");
          const text = await withDeadline(readTextFallback(path, { on }), effTimeout, sleepFn, `readTextFile (${on})`);
          if (text === null) return { status: "missing", text: null, stampKey: "", size: 0 };
          if (text.includes("\0")) return { status: "binary", text: null, stampKey: "", size: text.length };
          return { status: "ok", text, stampKey: "", size: text.length };
        }
        throw e;
      }
      if (r.code !== 0) throw new Error(r.stderr?.trim() || "Could not read remote file");
      const parsed = parseReadFastOutput(r.stdout, boundary);
      if (!parsed) throw new Error("Malformed remote read response");
      if (parsed.status === "ok") {
        setCachedRemoteText(path, on, { text: parsed.text, stampKey: parsed.stampKey, size: parsed.size });
      } else if (parsed.status === "missing") {
        invalidateRemoteTextCache(path, on);
      }
      return parsed;
    })().finally(() => {
      if (remoteTextInFlight.get(fKey) === flight) remoteTextInFlight.delete(fKey);
    }),
  };
  remoteTextInFlight.set(fKey, flight);
  return flight.promise;
}

const REMOTE_PUT = `
t=$1; tmp=$2; exp=$3
hash_of() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 < "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then sha256sum < "$1" | awk '{print $1}'
  elif command -v python3 >/dev/null 2>&1; then python3 -c 'import hashlib,sys;print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$1"
  else exit 98; fi
}
if [ "$exp" = absent ]; then
  if [ -e "$t" ] || [ -L "$t" ]; then exit 17; fi
else
  [ -f "$t" ] || exit 17
  cur=$(hash_of "$t") || exit $?
  [ "$cur" = "$exp" ] || exit 17
fi
cat > "$tmp" || { rm -f "$tmp"; exit 1; }
if [ "$exp" = absent ]; then
  if [ -e "$t" ] || [ -L "$t" ]; then rm -f "$tmp"; exit 17; fi
else
  cur2=$(hash_of "$t") || { rm -f "$tmp"; exit 1; }
  [ "$cur2" = "$exp" ] || { rm -f "$tmp"; exit 17; }
fi
cat "$tmp" > "$t"; code=$?
rm -f "$tmp"
exit $code`;

const FALLBACK_SH = `
case "$1" in
look) if [ -e "$2" ] || [ -L "$2" ]; then cksum < "$2" && cat "$2"; else echo absent; fi ;;
part|done)
  [ "$6" = 1 ] && { : > "$3" || exit 1; }
  printf %s "$4" >> "$3" || { rm -f "$3"; exit 1; }
  [ "$1" = part ] && exit 0
  if [ "$5" = absent ]; then { [ -e "$2" ] || [ -L "$2" ]; } && { rm -f "$3"; exit 17; }
  elif [ ! -f "$2" ] || [ "$(cksum < "$2")" != "$5" ]; then rm -f "$3"; exit 17; fi
  cat "$3" > "$2"; c=$?; rm -f "$3"; exit $c ;;
drop) rm -f "$3" ;;
esac`;

const runSh = (on, ...args) => exec("sh", ["-c", FALLBACK_SH, "sh", ...args], { on, timeout: TIMEOUT });

export function pieces(text) {
  const out = [];
  for (let at = 0; at < text.length; ) {
    let end = Math.min(text.length, at + PIECE);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    out.push(text.slice(at, end));
    at = end;
  }
  return out.length ? out : [""];
}

export class Stale extends Error {
  constructor() { super("The file changed on the other machine while it was being saved"); }
}

async function writeChunkedFallback(path, on, text, expected) {
  const seen = await runSh(on, "look", path);
  if (seen.code !== 0) throw new Error(seen.stderr.trim() || "The file can't be read");
  const br = seen.stdout.indexOf("\n");
  const sum = (br < 0 ? seen.stdout : seen.stdout.slice(0, br)).trim();
  if (sum === "absent" ? expected !== null : expected === null || seen.stdout.slice(br + 1) !== expected) throw new Stale();
  const slash = path.lastIndexOf("/");
  const beside = `${path.slice(0, slash + 1)}.${path.slice(slash + 1)}.herdr-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const parts = pieces(text);
  for (let i = 0; i < parts.length; i++) {
    const last = i === parts.length - 1;
    let r;
    try { r = await runSh(on, last ? "done" : "part", path, beside, parts[i], sum, i === 0 ? "1" : "0"); }
    catch (e) { runSh(on, "drop", path, beside).catch(() => {}); throw e; }
    if (r.code === 17) throw new Stale();
    if (r.code !== 0) { if (!last) runSh(on, "drop", path, beside).catch(() => {}); throw new Error(r.stderr.trim() || "The file can't be written"); }
  }
}

export async function write(path, on, text, expected, { sleepFn = null } = {}) {
  const slash = path.lastIndexOf("/");
  const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const beside = `${path.slice(0, slash + 1)}.${path.slice(slash + 1)}.herdr-${nonce}`;
  const expHash = expected === null ? "absent" : createHash("sha256").update(expected, "utf8").digest("hex");
  const tmpDir = `${appHome()}/data/remote-tmp`;
  const localTmp = `${tmpDir}/put-${nonce}.tmp`;
  try {
    await mkdir(tmpDir, { recursive: true });
    await writeFile(localTmp, text, "utf8");
    const runPut = isWinPlatform(app()?.platform)
      ? (async () => {
        const node = await findNodeBin({ exec, home: home(), appHome: appHome(), platform: app()?.platform });
        if (!node) return { code: 98, stdout: "", stderr: "Node.js not found" };
        return exec(node, [`${appHome()}/mods/file-editor/hc-stream.mjs`, "put", on, path, beside, expHash, localTmp], { timeout: TIMEOUT });
      })()
      : exec("sh", [
        "-c",
        'HC=$(command -v hc 2>/dev/null || echo "$HOME/.local/bin/hc"); [ -x "$HC" ] || exit 98; exec "$HC" exec --stdin --on "$1" --timeout 55 -- sh -c "$2" herdr-put "$3" "$4" "$5" < "$6"',
        "remote-put",
        on,
        REMOTE_PUT,
        path,
        beside,
        expHash,
        localTmp,
      ], { timeout: TIMEOUT });
    const r = await withDeadline(runPut, TIMEOUT + 2000, sleepFn, `remote save (${on})`);
    if (r.code === 0) {
      setCachedRemoteText(path, on, { text, stampKey: "", size: text.length });
      return;
    }
    if (r.code === 17) throw new Stale();
    if (r.code === 98) {
      await withDeadline(writeChunkedFallback(path, on, text, expected), TIMEOUT + 2000, sleepFn, `remote save fallback (${on})`);
      setCachedRemoteText(path, on, { text, stampKey: "", size: text.length });
      return;
    }
    throw new Error(r.stderr.trim() || "The file can't be written");
  } catch (e) {
    if (e instanceof Stale) throw e;
    if (/not found|cannot start/i.test(String(e?.message ?? e))) {
      await withDeadline(writeChunkedFallback(path, on, text, expected), TIMEOUT + 2000, sleepFn, `remote save fallback (${on})`);
      setCachedRemoteText(path, on, { text, stampKey: "", size: text.length });
      return;
    }
    throw e;
  } finally {
    unlink(localTmp).catch(() => {});
  }
}
