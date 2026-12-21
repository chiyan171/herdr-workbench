// Zero-Node cached remote Python 3 runner for Herdr Session Manager.
// Copies remote-agent.py once per content hash into ~/.cache/herdr-session-manager/ on each remote host
// and executes it over Herdr's native `exec(..., { on: machine })` RPC channel.

const REMOTE_DIR = ".cache/herdr-session-manager";
const CHUNK_SIZE = 12000;
const MISSING = 97;

function fnv1a(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function utf8Length(text) {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

const RUN_SH = `f=$1; n=$2; shift 2
PY=$(command -v python3 2>/dev/null || echo /usr/bin/python3)
[ -x "$PY" ] || { echo "python3: not found" >&2; exit 127; }
[ -f "$f" ] && [ "$(wc -c < "$f" | tr -d ' ')" = "$n" ] || exit ${MISSING}
exec "$PY" "$f" "$@"`;

const FIRST_SH = `mkdir -p "$(dirname "$1")" && printf %s "$2" > "$1"`;
const MORE_SH = `printf %s "$2" >> "$1"`;
const DONE_SH = `p=$1; f=$2; n=$3
if [ "$(wc -c < "$p" | tr -d ' ')" != "$n" ]; then rm -f "$p"; echo "remote script size mismatch" >&2; exit 1; fi
mv -f "$p" "$f" || exit 1
d=$(dirname "$f")
find "$d" -name 'remote-agent-*.py' ! -name "$(basename "$f")" -mtime +14 -exec rm -f {} + 2>/dev/null
true`;

function raceWithSleep(promise, ms, sleepFn, label = "remote exec timeout") {
  if (typeof sleepFn !== "function" || !(ms > 0)) return promise;
  promise.catch(() => {});
  return Promise.race([
    promise,
    Promise.resolve(sleepFn(ms)).then(() => {
      throw new Error(`${label} (${ms}ms)`);
    }),
  ]);
}

async function copyScript(execFn, machine, text, destPath, { timeout = 15000, sleepFn = null, deadlineAt = 0 } = {}) {
  const part = `${destPath}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}.part`;
  const runStep = (cmd, args) => {
    const rem = deadlineAt > 0 ? Math.max(1000, deadlineAt - Date.now()) : timeout;
    if (deadlineAt > 0 && Date.now() >= deadlineAt) throw new Error(`remote copy timeout (${timeout}ms)`);
    const stepTimeout = Math.min(timeout, rem);
    return raceWithSleep(
      execFn(cmd, args, { on: machine, timeout: stepTimeout }),
      stepTimeout + 2000,
      sleepFn,
      `remote copy timeout (${machine})`,
    );
  };
  let i = 0;
  do {
    let end = Math.min(i + CHUNK_SIZE, text.length);
    const c = text.charCodeAt(end - 1);
    if (end < text.length && c >= 0xd800 && c <= 0xdbff) end--;
    const r = await runStep("sh", ["-c", i === 0 ? FIRST_SH : MORE_SH, "sh", part, text.slice(i, end)]);
    if (r.code !== 0) throw new Error((r.stderr || "").trim().split("\n")[0] || `copy failed (${r.code})`);
    i = end;
  } while (i < text.length);
  const done = await runStep("sh", ["-c", DONE_SH, "sh", part, destPath, String(utf8Length(text))]);
  if (done.code !== 0) throw new Error((done.stderr || "").trim().split("\n")[0] || `finalize failed (${done.code})`);
}

export async function runRemotePython(
  execFn,
  machine,
  scriptText,
  args = [],
  { timeout = 20000, sleepFn = null, totalTimeout = 0 } = {},
) {
  const bytes = utf8Length(scriptText);
  const destPath = `${REMOTE_DIR}/remote-agent-${fnv1a(scriptText)}-${bytes}.py`;
  const perCallTimeout = Math.max(3000, Number(timeout) || 20000);
  const overallMs = totalTimeout > 0 ? Math.max(perCallTimeout, Number(totalTimeout)) : Math.max(perCallTimeout + 5000, 25000);
  const deadlineAt = typeof sleepFn === "function" ? Date.now() + overallMs : 0;
  const run = () => {
    const rem = deadlineAt > 0 ? Math.max(1000, deadlineAt - Date.now()) : perCallTimeout;
    if (deadlineAt > 0 && Date.now() >= deadlineAt) throw new Error(`remote exec timeout (${machine})`);
    const callTimeout = Math.min(perCallTimeout, rem);
    return raceWithSleep(
      execFn("sh", ["-c", RUN_SH, "sh", destPath, String(bytes), ...args], { on: machine, timeout: callTimeout }),
      callTimeout + 2000,
      sleepFn,
      `remote exec timeout (${machine})`,
    );
  };
  const r = await run();
  if (r.code !== MISSING) return r;
  await copyScript(execFn, machine, scriptText, destPath, { timeout: perCallTimeout, sleepFn, deadlineAt });
  return run();
}
