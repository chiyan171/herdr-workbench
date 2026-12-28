#!/usr/bin/env node
// Drives a throwaway Herdr window with this checkout's mods. Usage: see SKILL.md, or run with no arguments.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../../..");
const CACHE = path.join(os.homedir(), ".cache/wb-verify");
fs.mkdirSync(CACHE, { recursive: true });
// Not a temp folder: Sessions hides everything under /tmp and /var/folders as a sub-agent.
const base = path.resolve(process.env.WBV_DIR || path.join(CACHE, "run"));
const DIR = path.join(fs.realpathSync(path.dirname(base)), path.basename(base));
// The app home sits inside HOME as on a real machine: Herdr lets mods read files under HOME only.
const HOME = path.join(DIR, "home"), APP = path.join(HOME, ".config/herdr-app"), BIN = path.join(DIR, "bin"), STATE = path.join(DIR, "s");
const FIXTURE = path.join(HOME, "demo"), RUN = path.join(DIR, "run.json");
const SEEDED = "11111111-1111-4111-8111-111111111111";
const SESSION = "v"; // one letter: the core's socket path must stay within 103 bytes

const MODS = fs.readdirSync(path.join(REPO, "overlay/mods"), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);

const die = (msg, code = 1) => { console.error(`verify: ${msg}`); process.exit(code); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
const which = (name) => spawnSync("/usr/bin/which", [name], { encoding: "utf8" }).stdout.trim();
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// No inherited variables: HC_TERMINAL_ID and friends would point the test window at the caller's own terminals.
const ENV = {
  HOME, PATH: `${BIN}:/usr/bin:/bin:/usr/sbin:/sbin`, SHELL: "/bin/zsh", LANG: "en_US.UTF-8", TERM: "xterm-256color",
  USER: os.userInfo().username, LOGNAME: os.userInfo().username, TMPDIR: os.tmpdir(),
  HERDR_APP_HOME: APP, HC_SESSION: SESSION, XDG_STATE_HOME: STATE,
  XDG_CONFIG_HOME: path.join(HOME, ".config"), XDG_DATA_HOME: path.join(HOME, ".local/share"), XDG_CACHE_HOME: path.join(HOME, ".cache"),
  CFFIXED_USER_HOME: HOME, // WebKit files a page's data under the program's name, so the built-in browser would share the person's
  HERDR_APP_NO_UPDATE: "1", HERDR_TELEMETRY: "0", DO_NOT_TRACK: "1",
};
const inside = (cmd, args, opts = {}) => spawnSync(cmd, args, { env: ENV, cwd: DIR, encoding: "utf8", timeout: 60_000, ...opts });
const appCli = (...args) => inside(path.join(BIN, "herdr-app"), args);
const appJson = (...args) => { try { return JSON.parse(appCli(...args).stdout); } catch { return null; } };

const run = () => readJson(RUN) || die(`no test window in ${DIR}: run \`up\` first`);
const isOurs = (pid) => alive(pid) && spawnSync("/bin/ps", ["eww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout.includes(`HERDR_APP_HOME=${APP}`);
const log = (step, data) => fs.appendFileSync(path.join(run().evidence, "log.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), step, ...data })}\n`);

function ocr(png, text) {
  const src = path.join(HERE, "ocr.swift"), bin = path.join(CACHE, "ocr");
  if (!fs.existsSync(bin) || fs.statSync(bin).mtimeMs < fs.statSync(src).mtimeMs) {
    execFileSync("/usr/bin/swiftc", ["-O", src, "-o", bin], { stdio: "inherit" });
  }
  const out = execFileSync(bin, text === undefined ? [png] : [png, text], { encoding: "utf8" });
  return out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
function shoot(file) {
  const r = appCli("shot", file);
  if (r.status !== 0) die(`no screenshot: ${(r.stderr || r.stdout).trim()}`);
  return file;
}
// Waits until `text` is (or, with want = false, is no longer) on screen.
async function look(text, want = true, seconds = 8) {
  const png = path.join(DIR, "look.png"), end = Date.now() + seconds * 1000;
  for (;;) {
    const hits = ocr(shoot(png), text);
    if (Boolean(hits.length) === want) return hits;
    if (Date.now() > end) return want ? [] : hits;
    await sleep(300);
  }
}

// One mod at a time: Herdr adds mods of its own to the same folder, and --delete must not reach them.
const syncMod = (mod) => spawnSync("/usr/bin/rsync", ["-rc", "--delete", "--exclude=.DS_Store", `${REPO}/overlay/mods/${mod}/`, `${APP}/mods/${mod}/`], { encoding: "utf8" });

const NATIVE = [
  ["mods/web-viewer/native/herdr-webview.swift", "data/web-viewer/herdr-webview"],
  ["mods/docview/native/herdr-docrender.swift", "data/docview/herdr-docrender"],
  ["mods/docview/native/herdr-loconvert.c", "data/docview/herdr-loconvert"],
];
// The installer compiles three helpers (about 25 s). Keep them per source hash and hand them back on the next run.
function nativeCache(save) {
  for (const [src, out] of NATIVE) {
    const hash = crypto.createHash("sha256").update(fs.readFileSync(path.join(REPO, "overlay", src))).digest("hex").slice(0, 16);
    const kept = path.join(CACHE, `${path.basename(out)}-${hash}`), live = path.join(APP, out);
    const [from, to] = save ? [live, kept] : [kept, live];
    if (!fs.existsSync(from) || (save && fs.existsSync(to))) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    // The installer rebuilds when the source it has just copied is newer.
    if (!save) fs.utimesSync(to, new Date(), new Date(Date.now() + 3_600_000));
  }
}

function seed() {
  fs.mkdirSync(path.join(FIXTURE, "src"), { recursive: true });
  fs.writeFileSync(path.join(FIXTURE, "README.md"), "# Demo\n\nSeed text.\n");
  fs.writeFileSync(path.join(FIXTURE, "src/app.js"), "export const answer = 41;\n");
  const id = SEEDED, timestamp = new Date().toISOString();
  const say = (role, content) => JSON.stringify({ type: role, sessionId: id, cwd: FIXTURE, timestamp, entrypoint: "cli", isSidechain: false, message: { role, content } });
  const past = path.join(HOME, ".claude/projects/-demo");
  fs.mkdirSync(past, { recursive: true });
  fs.writeFileSync(path.join(past, `${id}.jsonl`), `${say("user", "Explain the seed answer")}\n${say("assistant", [{ type: "text", text: "It is 41." }])}\n`);
  const git = (...a) => { const r = inside("/usr/bin/git", ["-C", FIXTURE, ...a]); if (r.status !== 0) die(`fixture git ${a[0]}: ${r.stderr}`); };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Verify"); git("config", "user.email", "verify@example.invalid");
  git("add", "."); git("commit", "-q", "-m", "seed");
}

function shims() {
  fs.mkdirSync(BIN, { recursive: true });
  // Real agent CLIs are left out: they could sign in through the login keychain and spend the person's quota.
  execFileSync("/usr/bin/clang", [path.join(HERE, "stub-agent.c"), "-o", path.join(BIN, "claude")], { stdio: "inherit" });
  for (const name of ["herdr-app", "hc", "node", "rg", "pdftoppm", "soffice"]) {
    const real = name === "node" ? process.execPath : which(name);
    if (real) fs.symlinkSync(real, path.join(BIN, name));
    else if (name === "herdr-app" || name === "hc") die(`${name} is not on PATH: install and open Herdr Desktop once`);
  }
  // launchd labels are per user, not per home, so the scheduler toggle would unload the person's own agent.
  fs.writeFileSync(path.join(BIN, "launchctl"), `#!/bin/sh\necho "launchctl $*" >> '${DIR}/blocked.log'\necho "blocked by verify" >&2\nexit 1\n`, { mode: 0o755 });
  // Notification Center is the person's own, too.
  fs.writeFileSync(path.join(BIN, "osascript"), `#!/bin/sh\ncase "$*" in *"display notification"*) echo "$*" >> '${DIR}/notices.log' ;; *) exec /usr/bin/osascript "$@" ;; esac\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(BIN, "open"), `#!/bin/sh\necho "open $*" >> '${DIR}/blocked.log'\n`, { mode: 0o755 });
}

async function launch(evidence) {
  const out = fs.openSync(path.join(evidence, "app.log"), "a");
  const child = spawn(fs.realpathSync(path.join(BIN, "herdr-app")), [], { env: ENV, cwd: DIR, detached: true, stdio: ["ignore", out, out] });
  child.unref();
  fs.writeFileSync(RUN, JSON.stringify({ pid: child.pid, evidence }));

  const end = Date.now() + 40_000;
  const ready = () => {
    const st = appJson("status");
    return st && !st.error && st.layout === "herdr-powertools";
  };
  while (!ready()) { if (Date.now() > end || !alive(child.pid)) die(`the window never answered, see ${evidence}/app.log`); await sleep(300); }
}
async function quit(pid) {
  if (!isOurs(pid)) return;
  process.kill(pid);
  for (let i = 0; i < 25 && alive(pid); i++) await sleep(200);
  if (alive(pid)) process.kill(pid, "SIGKILL");
}

async function up() {
  if (process.platform !== "darwin") die("this harness drives the macOS app only");
  if (fs.existsSync(DIR)) die(`${DIR} exists: run \`down\` first, or set WBV_DIR to another short path`);
  for (const socket of [path.join(STATE, "herdr-core", SESSION, `${SESSION}.holder.00000000.sock`), path.join(APP, "herdr-app.sock")]) {
    if (Buffer.byteLength(socket) > 103) die(`WBV_DIR is too long: ${socket} is ${Buffer.byteLength(socket)} bytes, the limit is 103`);
  }
  for (const d of [APP, HOME, STATE]) fs.mkdirSync(d, { recursive: true });
  shims(); seed();
  const evidence = path.join(CACHE, "evidence", `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${path.basename(DIR)}`);
  fs.mkdirSync(evidence, { recursive: true });

  nativeCache(false);
  const inst = inside("/bin/bash", [path.join(REPO, "install.sh"), "--skip-tests", "--target", APP], { cwd: REPO, timeout: 300_000, env: { ...ENV, HERDR_SKIP_CHECK: "1" } });
  fs.writeFileSync(path.join(evidence, "install.log"), `${inst.stdout}${inst.stderr}`);
  if (inst.status !== 0) die(`install failed, see ${evidence}/install.log`);
  nativeCache(true);

  await launch(evidence);
  await key("escape"); // the welcome: overlay.close answers ok and leaves it open
  if (appJson("status")?.overlays.includes("frame-welcome")) die("the welcome screen did not close");
  appCli("do", "space.new", "--name", "demo", "--folder", FIXTURE);
  if (!(await look("demo", true, 25)).length) die("the demo space never showed in the sidebar");
  await doctor();
  console.log(`evidence: ${evidence}\nfixture:  ${FIXTURE}`);
}

const cua = (tool, args) => {
  const r = spawnSync("cua-driver", ["call", tool, JSON.stringify({ session: `wbv-${path.basename(DIR)}`, ...args })], { encoding: "utf8", timeout: 60_000, maxBuffer: 64 << 20 });
  if (r.error) die("cua-driver is not installed: click, key and type need it");
  try { return JSON.parse(r.stdout); } catch { return { error: (r.stdout + r.stderr).trim().slice(0, 300) }; }
};
function target() {
  const { pid } = run();
  if (!isOurs(pid)) die(`pid ${pid} is not the test window: run \`doctor\``);
  const w = (cua("list_windows", { pid }).windows || []).find((x) => x.pid === pid && x.layer === 0);
  return w ? { pid, window_id: w.window_id } : die("the test window is not on screen");
}
// A read must come before every click: the driver refuses pixels it has not seen in this session.
const readWindow = (t) => cua("get_window_state", { ...t, max_image_dimension: 0, screenshot_out_file: path.join(DIR, "cua.png") });
const isLocked = (state) => state.background_input?.exact_window?.status === "screen_locked";
const sent = (step, data, r) => {
  // The driver answers a refused action with exit 0, sometimes even with an `effect`, so only a clean answer counts.
  const refusal = r.refusal || (r.effect === "refused" || r.code || r.error || r.ok === false || !(r.effect || r.ok) ? r.reason || r.code || r : null);
  log(step, { ...data, ...(refusal ? { refused: refusal } : {}) });
  if (refusal) die(`${step} was not delivered: ${JSON.stringify(refusal).slice(0, 400)}`);
};

async function locate(where, flags = {}) {
  let at = /^\d+,\d+$/.test(where) ? where.split(",").map(Number) : null;
  if (!at) {
    const hits = await look(where);
    const nth = Number(flags.nth || 1);
    if (!hits.length) die(`"${where}" is not on screen`);
    if (hits.length > 1 && !flags.nth) die(`"${where}" is on screen ${hits.length} times, add --nth: ${hits.map((h, i) => `${i + 1}=(${h.x},${h.y}) ${h.t}`).join("; ")}`);
    if (!hits[nth - 1]) die(`"${where}" has only ${hits.length} matches`);
    at = [hits[nth - 1].x, hits[nth - 1].y];
  }
  return at;
}
const refuseLocked = (t) => { if (isLocked(readWindow(t))) die("the screen is locked, so macOS delivers no clicks. Unlock it, or use key/type/do", 3); };

async function click(where, flags) {
  const t = target(), at = await locate(where, flags);
  refuseLocked(t);
  const r = cua("click", { ...t, x: at[0], y: at[1], ...(flags.right ? { button: "right" } : flags.double ? { count: 2 } : {}) });
  sent("click", { where, point: at }, r);
  await sleep(400);
}
// Herdr moves the keyboard focus when it draws, and with the display asleep it draws only when asked for a frame.
// Without this, the first keys after `do tab.new` are lost.
const drawFrame = () => shoot(path.join(DIR, "look.png"));
async function key(combo) {
  drawFrame();
  const parts = combo.split("-");
  const last = combo.endsWith("--") ? "-" : parts.pop();
  const modifiers = parts.filter(Boolean).map((m) => (m === "alt" ? "option" : m));
  sent("key", { combo }, cua("press_key", { ...target(), key: last === "enter" ? "return" : last, modifiers, locked_input: true }));
  await sleep(400);
}
const SHIFTED = Object.fromEntries([...'~!@#$%^&*()_+{}|:"<>?'].map((c, i) => [c, "`1234567890-=[]\\;',./"[i]]));
async function type(text, flags) {
  const t = target();
  if (flags.at) {
    const at = await locate(flags.at, flags);
    await click(at.join(","), {}); // the driver's own click-then-type does not move Herdr's focus
    sent("type", { text, where: flags.at, point: at }, cua("type_text", { ...t, text, literal: true, x: at[0], y: at[1] }));
  } else if (isLocked(readWindow(t))) {
    drawFrame();
    sent("type", { text }, cua("type_text", { ...t, text, literal: true, locked_input: true }));
  } else {
    // GPUI does not tell macOS which field has the focus, so the driver refuses whole strings without a point.
    if (!/^[\x20-\x7e]*$/.test(text)) die("only plain ASCII can be typed without --at <text|x,y>");
    drawFrame();
    const steps = [...text].map((c) => {
      const shift = c in SHIFTED || /[A-Z]/.test(c), key = SHIFTED[c] ?? (c === " " ? "space" : c.toLowerCase());
      return { tool: "press_key", args: { ...t, key, modifiers: shift ? ["shift"] : [], post_action_wait: "none" } };
    });
    for (let i = 0; i < steps.length; i += 40) sent("type", { text: text.slice(i, i + 40) }, cua("run_steps", { steps: steps.slice(i, i + 40) }));
  }
  await sleep(400);
}

async function doctor() {
  const rows = [], add = (ok, name, detail) => rows.push([ok, name, detail]);
  const r = run(), st = appJson("status");
  add(isOurs(r.pid), "window", `pid ${r.pid}, home ${APP}`);
  add(Boolean(st) && !st.error && st.errors?.length === 0, "status", st?.error || `layout ${st?.layout}, errors ${JSON.stringify(st?.errors)}`);
  const stale = MODS.filter((m) => spawnSync("/usr/bin/diff", ["-rq", "-x", ".DS_Store", "-x", "gpui-kit.d.ts", path.join(REPO, "overlay/mods", m), path.join(APP, "mods", m)]).status !== 0);
  add(!stale.length, "build", stale.length ? `differs from this checkout, run sync: ${stale.join(", ")}` : `${MODS.length} mods match this checkout`);
  const core = inside(path.join(BIN, "hc"), ["server", "status", "--json"]);
  add(/"pid":\d+/.test(core.stdout), "core", `own session "${SESSION}", ${/"live":(\d+)/.exec(core.stdout)?.[1] ?? "?"} live terminal(s)`);
  for (const [ok, name, detail] of rows) console.log(`${ok ? "ok  " : "FAIL"} ${name.padEnd(8)} ${detail}`);
  const locked = isLocked(readWindow(target()));
  console.log(`${locked ? "warn" : "ok  "} pointer  ${locked ? "screen locked: clicks are refused, key/type/do/see/shot work" : "clicks available"}`);
  if (rows.some(([ok]) => !ok)) process.exitCode = 1;
}

async function down() {
  const r = readJson(RUN);
  if (!fs.existsSync(DIR)) return console.log("nothing to stop");
  if (!fs.existsSync(APP)) die(`${DIR} is not a test directory, leaving it alone`);
  if (r) await quit(r.pid);
  // The mods' own daemons outlive the window, and one hc call from them wakes a stopped core. So they go first.
  // Everything of ours carries this run's directory in its command line.
  const ours = (dir) => spawnSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout.split("\n")
    .filter((l) => l.includes(`${dir}/`)).map((l) => parseInt(l, 10)).filter((pid) => pid !== process.pid);
  const end = async (dir, ms) => {
    for (const pid of ours(dir)) { try { process.kill(pid); } catch {} }
    for (let t = 0; t < ms && ours(dir).length; t += 200) await sleep(200);
  };
  await end(APP, 3000);
  if (fs.existsSync(path.join(STATE, "herdr-core"))) inside(path.join(BIN, "hc"), ["server", "stop"]);
  await end(DIR, 3000);
  await sleep(500);
  if (ours(DIR).length) die(`still running: ${ours(DIR).join(", ")}; ${DIR} is kept`);
  if (r && fs.existsSync(path.join(DIR, "blocked.log"))) fs.copyFileSync(path.join(DIR, "blocked.log"), path.join(r.evidence, "blocked.log"));
  fs.rmSync(DIR, { recursive: true, force: true });
  console.log(`stopped. evidence kept: ${r?.evidence ?? "none"}`);
}

function sync() {
  run();
  for (const m of MODS) { const r = syncMod(m); if (r.status !== 0) die(r.stderr); }
  // Its programs keep the code they started with. The mods start them again when needed.
  spawnSync("/usr/bin/pkill", ["-f", `${APP}/mods/.*-daemon\\.mjs`]);
}

const USAGE = `verify.mjs up | doctor | sync | restart | down
           agent   do <command> [--arg value]   status   ls   hc <args>
           see <text> [seconds]   gone <text> [seconds]   text
           key <cmd-shift-p>   type <text> [--at <text|x,y>]   click <text|x,y> [--nth N] [--right] [--double]
           shot <name>`;
const [cmd, ...rest] = process.argv.slice(2);
const pass = (r) => { process.stdout.write(r.stdout || ""); process.stderr.write(r.stderr || ""); process.exitCode = r.status ?? 1; };
switch (cmd) {
  case "up": await up(); break;
  case "doctor": await doctor(); break;
  case "restart": { const r = run(); await quit(r.pid); await launch(r.evidence); log("restart", {}); break; }
  case "down": await down(); break;
  case "sync": sync(); break;
  case "do": { const r = appCli("do", ...rest); log("do", { args: rest, out: (r.stdout || r.stderr).trim().slice(0, 500) }); pass(r); await sleep(400); break; }
  case "agent": { // the stub, in a new tab of the demo space, resumed on the seeded session
    const r = appCli("do", "tab.new", JSON.stringify({ folder: FIXTURE, argv: [path.join(BIN, "claude"), "--resume", SEEDED] }));
    log("agent", { out: r.stdout.trim() }); await sleep(1000); pass(r); break;
  }
  case "status": case "ls": run(); pass(appCli(cmd)); break;
  case "hc": run(); pass(inside(path.join(BIN, "hc"), rest)); break;
  case "text": run(); for (const h of ocr(shoot(path.join(DIR, "look.png")))) console.log(`${h.x},${h.y}\t${h.t}`); break;
  case "see": case "gone": {
    const want = cmd === "see", hits = await look(rest[0] ?? die(USAGE, 2), want, Number(rest[1] || 8));
    const ok = Boolean(hits.length) === want;
    log(cmd, { text: rest[0], ok });
    for (const h of hits) console.log(`${h.x},${h.y}\t${h.t}`);
    if (!ok) die(`"${rest[0]}" is ${want ? "not" : "still"} on screen`);
    break;
  }
  case "key": await key(rest[0] ?? die(USAGE, 2)); break;
  case "type": case "click": {
    const flags = {};
    for (let i = 1; i < rest.length; i++) flags[rest[i].replace(/^--/, "")] = /^--(nth|at)$/.test(rest[i]) ? rest[++i] : true;
    await (cmd === "type" ? type : click)(rest[0] ?? die(USAGE, 2), flags);
    break;
  }
  case "shot": {
    if (!/^[\w-]+$/.test(rest[0] || "")) die("shot needs a name made of letters, digits, - or _", 2);
    const file = shoot(path.join(run().evidence, `${rest[0]}.png`)), st = appJson("status");
    log("shot", { file: path.basename(file), errors: st?.errors, overlays: st?.overlays });
    console.log(file);
    break;
  }
  default: console.log(USAGE); process.exitCode = 2;
}
