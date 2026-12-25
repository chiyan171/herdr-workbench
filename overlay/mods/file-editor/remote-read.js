// Reads a file of an SSH machine for the editor, through a cache in memory and on disk.
import { randomBytes } from "crypto";
import { readFile, unlink } from "fs/promises";
import { exec, readTextFile } from "herdr";
import { cacheKeyOf, diskCachePath, remoteTextCache, remoteTextInFlight, setCachedRemoteText, withDeadline } from "./remote.js";

export const REMOTE_READ_TIMEOUT_MS = 15000;
const remoteReadShellCaps = globalThis[Symbol.for("file-editor.remoteShellCaps.v1")] instanceof Map
  ? globalThis[Symbol.for("file-editor.remoteShellCaps.v1")]
  : (globalThis[Symbol.for("file-editor.remoteShellCaps.v1")] = new Map());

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
