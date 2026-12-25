// 1-RTT streaming remote file saver with SHA-256 CAS check + 1-RTT conditional reader & L1/L2 SWR cache.
// Preserves file mode, owner, and symlinks by replacing content in-place after verifying expected SHA-256.
import { createHash } from "crypto";
import { mkdir, unlink, writeFile } from "fs/promises";
import { appHome, exec, home, window as app } from "herdr";
import { findNodeBin, isWinPlatform } from "./platform-runtime.js";

const PIECE = 30000;
const TIMEOUT = 60000;
const MAX_CACHE_ENTRIES = 64;
const MAX_DISK_CACHE_BYTES = 512 * 1024;

export const remoteTextCache = globalThis[Symbol.for("file-editor.remoteTextCache.v1")] instanceof Map
  ? globalThis[Symbol.for("file-editor.remoteTextCache.v1")]
  : (globalThis[Symbol.for("file-editor.remoteTextCache.v1")] = new Map());
export const remoteTextInFlight = globalThis[Symbol.for("file-editor.remoteTextInFlight.v1")] instanceof Map
  ? globalThis[Symbol.for("file-editor.remoteTextInFlight.v1")]
  : (globalThis[Symbol.for("file-editor.remoteTextInFlight.v1")] = new Map());

// Hot-reload sanitizer: never inherit stranded QuickJS Promises across `herdr-app reload`.
remoteTextInFlight.clear();

export const cacheKeyOf = (path, on) => `${on ?? ""}\0${path ?? ""}`;
const diskCacheDir = () => `${appHome()}/data/file-editor/remote-text-cache`;
export const diskCachePath = (path, on) => `${diskCacheDir()}/${createHash("sha256").update(cacheKeyOf(path, on)).digest("hex").slice(0, 20)}.json`;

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
