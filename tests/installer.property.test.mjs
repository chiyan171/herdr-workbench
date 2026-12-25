// What an install, an update, a way back and an uninstall leave behind, whatever was there before and wherever they are cut off.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { mulberry32 } from "./fuzz-rng.mjs";
import * as lib from "../scripts/install-lib.mjs";
import { runDoctor } from "../scripts/doctor.mjs";
import { checkSharedMirrors, SHARED_MIRRORS } from "../scripts/sync-shared.mjs";

const REPO = path.resolve(import.meta.dirname, "..");
const POSIX = { skip: process.platform === "win32" && "install.sh is for macOS and Linux" };
/** Random choices from a seed. */
function chance(seed) {
  const rnd = mulberry32(seed), int = (n) => Math.floor(rnd() * n), pick = (list) => list[int(list.length)];
  return { rnd, int, pick, some: (list, p = 0.5) => list.filter(() => rnd() < p) };
}
const box = (t, name) => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `herdr-${name}-`))); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const put = (file, text, mode = 0o644) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); fs.chmodSync(file, mode); return file; };
const json = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
/** Every file under `dir` with its text and rights, but not what the installer keeps for itself. */
function tree(dir) {
  const out = {};
  (function walk(d, at) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = at + e.name, file = path.join(d, e.name);
      if (rel === "data/herdr-recovery" || /\.tmp\.\d+\.\d+$/.test(rel)) continue; // the second is what a dead program was writing
      if (e.isDirectory()) walk(file, `${rel}/`); else out[rel] = `${(fs.statSync(file).mode & 0o777).toString(8)} ${fs.readFileSync(file, "utf8")}`;
    }
  })(dir, "");
  return out;
}

const LAYOUT = "layouts/herdr-powertools.json", MODS = ["m1", "m2", "m3", "m4"];
const MANAGED = ["settings.json", "keys.json", LAYOUT, "data/browser-annotator/web-prefs.json", "data/herdr-workbench/runtime-env.json", "data/web-viewer/herdr-webview", "data/docview/herdr-docrender", "data/docview/herdr-loconvert"];
/** Runs `work`; before change number `at` of a file the program is dead: what it was writing is half there, and nothing after it happens. */
function cutOff(at, work) {
  const names = ["writeFileSync", "appendFileSync", "renameSync", "unlinkSync", "rmSync", "rmdirSync", "mkdirSync", "copyFileSync", "symlinkSync", "chmodSync"], real = Object.fromEntries(names.map((n) => [n, fs[n]]));
  let n = 0;
  for (const name of names) fs[name] = (...a) => {
    if (n++ < at) return real[name](...a);
    if (n === at + 1 && name === "writeFileSync") real.writeFileSync(a[0], String(a[1]).slice(0, String(a[1]).length / 2));
    throw Object.assign(new Error("dead"), { code: "EDEAD" });
  };
  try { return { value: work(), dead: n > at }; } catch (e) { if (n <= at) throw e; return { dead: true }; } finally { Object.assign(fs, real); }
}

test("IN2: of installers that run at the same time one works on a folder, and one that died does not keep the others out", (t) => {
  const SEED = 0x1002, dir = box(t, "lock"), c = chance(SEED), { rnd, int, pick } = c;
  const live = [process.pid, process.ppid, 1]; let dead = 4_100_000, holder = 0; // 0: nobody, or one that is gone
  for (let i = 0; i < 300; i++) {
    const pid = rnd() < 0.7 ? pick(live) : ++dead, act = pick(["take", "take", "leave"]), what = `seed ${SEED}, step ${i}: ${pid} ${act}s it, held by ${holder}`;
    if (act === "leave") { lib.releaseTargetLock(dir, { ownerPid: pid }); if (holder === pid) holder = 0; continue; }
    let got = true;
    try { lib.acquireTargetLock(dir, { ownerPid: pid, timeoutMs: 0 }); } catch (e) { got = false; assert.match(e.message, new RegExp(`busy.*pid=${holder}`), what); }
    assert.equal(got, !holder || holder === pid, what);
    if (got) holder = live.includes(pid) ? pid : 0;
  }
});

/** The real install.sh and a small workbench, with the folders where macOS keeps programs moved into `dir`. */
function scripted(dir) {
  const repo = path.join(dir, "repo"), root = path.join(dir, "root");
  const text = fs.readFileSync(path.join(REPO, "install.sh"), "utf8").replaceAll("/opt/homebrew/bin", `${root}/brew`).replaceAll("/usr/local/bin", `${root}/local`).replaceAll("/Applications", `${root}/Applications`).replaceAll(`$HOME${root}/Applications`, "$HOME/Applications");
  put(path.join(repo, "install.sh"), text);
  put(path.join(repo, "overlay/mods/m1/main.js"), "x"); put(path.join(repo, "overlay", LAYOUT), "{}"); put(path.join(repo, "scripts/install-lib.mjs"), "");
  return { repo, root, text };
}
const run = (cmd, args, options) => new Promise((done) => { const p = execFile(cmd, args, { encoding: "utf8", timeout: 60000, ...options }, (e, stdout, stderr) => done({ code: e ? e.code ?? 1 : 0, stdout, stderr, out: stdout + stderr })); p.stdin.end(options?.input ?? ""); });

test("IN3: a Mac that lacks something is told all of it at once and nothing is changed; one that has it gets the rest, however the script came to it and wherever its programs are", POSIX, async (t) => {
  const SEED = 0x1003, dir = box(t, "fresh"), { repo, root } = scripted(dir), seen = { blocked: 0, went: 0 };
  // `curl | bash` has no folder of its own and fetches the rest.
  const tar = path.join(dir, "repo.tar.gz"); spawnSync("tar", ["-czf", tar, "-C", dir, "repo"]);
  const NODE = [".local/bin", ".volta/bin", ".fnm/aliases/default/bin", ".local/share/mise/shims", ".asdf/shims", ".nvm/versions/node/v9.1.0/bin", ".nvm/versions/node/v22.10.0/bin"];
  const cases = Array.from({ length: 28 }, (_, i) => i);
  await Promise.all([0, 1, 2, 3].map(async (lane) => { for (const i of cases.filter((n) => n % 4 === lane)) {
    const { rnd, pick, some } = chance(SEED + i), home = path.join(dir, `home${i}`), bin = path.join(dir, `bin${i}`), calls = path.join(dir, `calls${i}`), app = path.join(home, "app");
    fs.mkdirSync(home); fs.mkdirSync(bin); fs.writeFileSync(calls, "");
    const tell = (name) => `#!/bin/bash\necho "${name} $*" >> '${calls}'\n`;
    const has = { herdr: rnd() < 0.6, brew: rnd() < 0.7, node: rnd() < 0.6, browser: rnd() < 0.5 }, deps = rnd() < 0.7, piped = rnd() < 0.6, homes = some(NODE, 0.35);
    if (has.node && !homes.length) homes.push(pick(NODE));
    const nodeText = `${tell("node")}case "$*" in *run-locked*) exit 0;; esac\n`;
    if (has.node) for (const h of homes) put(path.join(home, h, "node"), nodeText, 0o755);
    if (has.herdr) put(path.join(home, ".local/bin/herdr-app"), "#!/bin/sh\n", 0o755);
    // Homebrew asks nothing, but what it starts may read what it is given. It brings Node.js.
    const brew = `${tell("brew")}cat > /dev/null\n[ "$2" != node ] || { mkdir -p '${home}/.local/bin'; printf '%s' '${nodeText.replaceAll("'", `'\\''`)}' > '${home}/.local/bin/node'; chmod +x '${home}/.local/bin/node'; }\n`;
    if (has.brew) put(path.join(home, ".local/bin/brew"), brew, 0o755);
    if (has.browser) put(path.join(home, `Applications/${pick(["Google Chrome", "Chromium", "Brave Browser", "Microsoft Edge"])}.app/Contents/MacOS/x`), "", 0o755);
    const appDir = has.browser && fs.readdirSync(path.join(home, "Applications"))[0]; if (appDir) fs.renameSync(path.join(home, "Applications", appDir, "Contents/MacOS/x"), path.join(home, "Applications", appDir, "Contents/MacOS", appDir.slice(0, -4)));
    put(path.join(bin, "curl"), `#!/bin/bash\ncp '${tar}' "\${@: -1}"\n`, 0o755);
    const args = ["--target", app, ...(deps ? ["--install-deps"] : [])], env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, TMPDIR: dir };
    const r = await (piped ? run("/bin/bash", ["-s", "--", ...args], { env, cwd: dir, input: fs.readFileSync(path.join(repo, "install.sh"), "utf8") }) : run("/bin/bash", [path.join(repo, "install.sh"), ...args], { env, cwd: dir }));
    const said = fs.readFileSync(calls, "utf8"), what = `seed ${SEED + i}: ${JSON.stringify({ has, deps, piped, homes })}\n${r.out}\n${said}`;
    const lacks = { "Herdr Desktop": !has.herdr, Homebrew: deps && !has.brew, "Node.js": !deps && !has.node }, blocked = lacks.Homebrew || lacks["Node.js"];
    for (const [name, x] of Object.entries(lacks)) assert.equal(new RegExp(`^  - ${name}`, "m").test(r.out), x, `${what}\n${name}`);
    seen[blocked ? "blocked" : "went"]++;
    if (blocked) { assert.deepEqual([r.code, said, fs.existsSync(app)], [1, "", false], `${what}\nnothing is done`); continue; }
    assert.ok(/^node .*run-locked/m.test(said), `${what}\nit goes on to the end`);
    if (deps) assert.equal(/google-chrome/.test(said), !has.browser, `${what}\nthe browser`);
    // Of several under nvm the newest, by number and not by letter.
    if (!deps) { const first = homes.map((h) => NODE.indexOf(h)).sort((a, b) => a - b)[0], want = first < 5 ? NODE[first] : homes.toSorted((a, b) => NODE.indexOf(b) - NODE.indexOf(a))[0]; assert.ok(r.out.includes(`[OK] node -> ${path.join(home, want, "node")}`), `${what}\n${want}`); }
  } }));
  assert.ok(seen.blocked > 5 && seen.went > 5, JSON.stringify(seen));
});

test("IN4: an update, a way back and an uninstall end the programs of this Herdr and of no other, and its login item goes only with its program", POSIX, async (t) => {
  const SEED = 0x1004, dir = box(t, "stop"), { repo } = scripted(dir), label = "dev.herdr.workbench.scheduler";
  const OURS = ["mods/browser-annotator/annotator-daemon.mjs", "mods/docview/docview-daemon.mjs", "mods/file-editor/html-daemon.mjs", "mods/session-manager/session-daemon.mjs", "mods/scheduler/scheduler-daemon.mjs", "data/web-viewer/herdr-webview", "data/docview/herdr-docrender", "data/docview/herdr-loconvert"];
  await Promise.all(Array.from({ length: 4 }, async (_, lane) => { for (let i = lane; i < 24; i += 4) {
    const { rnd, pick } = chance(SEED + i), home = path.join(dir, `h${i}`), log = path.join(dir, `log${i}`), bin = path.join(dir, `b${i}`);
    const names = ["herdr-app", "herdr.app", "herdrxapp", "herdr+app", "my herdr", "herdr (old)", "herdr-app-2", "h[1]"], name = pick(names), app = path.join(home, name), other = path.join(home, pick(names.filter((n) => n !== name)));
    fs.mkdirSync(app, { recursive: true }); fs.writeFileSync(log, "");
    const there = rnd() < 0.5, mine = pick([app, other, null]), plist = path.join(home, `Library/LaunchAgents/${label}.plist`), script = "mods/scheduler/scheduler-daemon.mjs";
    if (there) put(path.join(app, script), "");
    if (mine) put(plist, `<string>/usr/bin/node</string>\n<string>${mine}/${script}</string>`);
    // `pkill -f` ends each process whose command line the pattern is found in. grep reads it the same way.
    put(path.join(bin, "pkill"), `#!/bin/bash\ngrep -nE -e "$2" '${bin}/processes' | cut -d: -f1 >> '${log}'\n`, 0o755);
    put(path.join(bin, "launchctl"), `#!/bin/bash\necho "launchctl $1" >> '${log}'\n`, 0o755);
    put(path.join(bin, "node"), "#!/bin/bash\nexit 0\n", 0o755);
    const lines = [app, other].flatMap((root) => OURS.map((p) => `/usr/bin/node ${root}/${p} ${root}/data/x.json`));
    put(path.join(bin, "processes"), `${lines.join("\n")}\n/usr/bin/vim ${app}/settings.json\n`);
    const how = pick(["--rollback", "--uninstall"]), r = await run("/bin/bash", [path.join(repo, "install.sh"), how, "--target", app], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, HERDR_LOCKED_EXEC: "1" } });
    const did = fs.readFileSync(log, "utf8").split("\n").filter(Boolean), what = `seed ${SEED + i}: ${how} of ${name} beside ${path.basename(other)}, login item of ${mine && path.basename(mine)}`;
    assert.equal(r.code, 0, `${what}\n${r.out}`);
    assert.deepEqual([...new Set(did.filter((x) => /^\d/.test(x)))].map(Number).sort((a, b) => a - b), OURS.map((_x, n) => n + 1), `${what}: the programs that are ended`);
    assert.deepEqual([did.filter((x) => /^launchctl/.test(x)), fs.existsSync(plist)], mine !== app ? [[], Boolean(mine)] : there ? [["launchctl kickstart"], true] : [["launchctl bootout"], false], `${what}: the login item, ${there ? "with" : "without"} its program`);
  } }));
});

test("IN5: on Windows, too, an update ends each daemon that runs the old code, also one that knows no way to end, and no other program that has its number or its port", async (t) => {
  const SEED = 0x1005, dir = box(t, "daemons"), kids = [];
  t.after(() => kids.forEach((k) => k.kill("SIGKILL")));
  const script = put(path.join(dir, "daemon.mjs"), `import http from "node:http"; const [token, header, kind] = process.argv.slice(2);
    http.createServer((q, r) => {
      if (kind === "stranger" || q.headers[header] !== token) return r.writeHead(kind === "stranger" ? 200 : 403).end(kind === "stranger" ? "<html>" : "{}");
      if (q.url === "/health") return r.end(JSON.stringify({ ok: true, pid: process.pid }));
      if (q.url === "/shutdown" && q.method === "POST" && kind !== "old") { r.end('{"ok":true}'); return setTimeout(() => process.exit(), 10); }
      r.writeHead(404).end("{}");
    }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`);
  const FILES = [["session-manager/daemon.json", "x-herdr-token"], ["file-editor-preview/html-daemon.json", "x-herdr-token"], ["docview/daemon.json", "x-docview-token"], ["browser-annotator/daemon.json", "x-annotator-token"], ["scheduler/daemon.json", "x-sched-token"]];
  await Promise.all(Array.from({ length: 5 }, async (_, i) => {
    const { rnd, pick } = chance(SEED + i), app = path.join(dir, `app${i}`), all = [];
    fs.mkdirSync(app);
    await Promise.all(FILES.map(async ([file, header]) => {
      const kind = pick(["good", "good", "old", "stranger", "gone", "none"]), token = `t${Math.floor(rnd() * 1e9)}`;
      if (kind === "none") return;
      if (file.startsWith("scheduler") && kind === "old") return; // it could be asked from its first version on
      const kid = spawn(process.execPath, [script, token, header, kind], { stdio: ["ignore", "pipe", "ignore"] }); kids.push(kid);
      const port = Number(String(await new Promise((r) => { kid.stdout.once("data", r); })).trim());
      if (kind === "gone") { kid.kill("SIGKILL"); await new Promise((r) => { kid.once("exit", r); }); }
      // In the note of one that is gone is the number of a program that has nothing to do with it.
      put(path.join(app, "data", file), JSON.stringify({ v: 1, pid: kind === "gone" || kind === "stranger" ? process.pid : kid.pid, host: "127.0.0.1", port, token }));
      all.push({ file, kind, kid });
    }));
    const r = await run(process.execPath, [path.join(REPO, "scripts/install-overlay.mjs"), "uninstall", app], { env: { ...process.env, HOME: dir, USERPROFILE: dir } });
    const what = `seed ${SEED + i}: ${all.map((x) => `${x.file} ${x.kind}`)}\n${r.out}`;
    assert.equal(r.code, 0, what);
    for (let n = 0; n < 40 && all.some((x) => /good|old/.test(x.kind) && x.kid.exitCode === null && x.kid.signalCode === null); n++) await sleep(25);
    for (const x of all) if (x.kind !== "gone") assert.equal(x.kid.exitCode === null && x.kid.signalCode === null, x.kind === "stranger", `${what}: ${x.file}`);
  }));
});

test("IN6: on Windows a program is found under each name it may have there, in the first folder that has it", (t) => {
  const SEED = 0x1006, dir = box(t, "path");
  for (let i = 0; i < 200; i++) {
    const { rnd, int, pick, some } = chance(SEED + i), dirs = ["a", "b", "C", "d e"].map((d) => path.join(dir, String(i), d)), platform = pick(["win32", "darwin"]), win = platform === "win32", there = [];
    for (const d of dirs) for (const ext of some(win ? [".exe", ".cmd", ".bat", ".com", "", ".txt"] : ["", ".exe"], 0.25)) { put(path.join(d, `tool${ext}`), "", 0o755); there.push([d, ext]); }
    const cut = int(5), onPath = dirs.slice(0, cut), extraDirs = dirs.slice(cut), exts = win ? [".exe", ".cmd", ".bat", ".com"] : [""];
    const want = dirs.flatMap((d) => exts.map((e) => [d, e])).find(([d, e]) => there.some(([d2, e2]) => d2 === d && e2 === e));
    assert.equal(lib.detectExecutable("tool", { pathEnv: onPath.join(win ? ";" : ":") + (rnd() < 0.3 ? (win ? ";" : ":") : ""), extraDirs, platform }), want ? path.join(want[0], `tool${want[1]}`) : null, `seed ${SEED + i}, ${platform}: ${JSON.stringify(there)}`);
  }
});

test("IN8: the health check warns of old rubbish that can go and not of what can still be undone, through whatever path it is started", async (t) => {
  const SEED = 0x1008, MB = 1024 * 1024, dir = box(t, "disk"), seen = { warn: 0, ok: 0 };
  for (let i = 0; i < 24; i++) {
    const { rnd, int, pick } = chance(SEED + i), app = path.join(dir, String(i)), trash = path.join(app, "data/session-manager/trash"), now = Date.now(); let old = 0;
    for (let n = int(5); n; n--) {
      const fresh = rnd() < 0.5, at = now - (fresh ? int(8 * 60000) : 12 * 60000 + int(9e8)), size = int(90) * MB, batch = path.join(trash, `${at}-${int(1e6)}`), file = path.join(batch, "a", "s.jsonl");
      put(file, ""); fs.truncateSync(file, size); fs.utimesSync(batch, at / 1000, at / 1000); if (!fresh) old += size;
    }
    const gens = pick([0, 3, 10, 11, 14]); for (let g = 0; g < gens; g++) put(path.join(app, `data/herdr-recovery/generations/g${g}/manifest.json`), "{}");
    const { checks } = await runDoctor({ targetDir: app, pathEnv: "", extraDirs: [] }), { status, detail } = checks.find((x) => x.id === "data-disk-budget"), want = old > 100 * MB + 1e5 || gens > 10 ? "warn" : "ok";
    if (Math.abs(old - 100 * MB) > 1e5) assert.equal(status, want, `seed ${SEED + i}: ${old / MB} MB of old rubbish, ${gens} ways back: ${detail}`);
    seen[want]++;
  }
  assert.ok(seen.warn > 4 && seen.ok > 4);
  if (process.platform === "win32") return;
  await Promise.all(Array.from({ length: 4 }, async (_, i) => {
    let at = REPO; const { int } = chance(SEED + i);
    for (let n = 1 + int(3); n; n--) { const link = path.join(dir, `link${i}-${n}`); fs.symlinkSync(at, link); at = link; }
    const r = await run(process.execPath, [path.join(at, "scripts/doctor.mjs"), "--json", "--target", path.join(dir, "none")], { cwd: dir });
    assert.ok(JSON.parse(r.stdout || "{}").checks?.length > 5, `seed ${SEED + i}: started as ${at} it says nothing`);
  }));
});

test("IN9: whatever private thing is in whatever file of the repository, the check names the file, the line and the kind, and does not print it", async (t) => {
  const SEED = 0x1009, dir = box(t, "privacy"), letters = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const EXT = ["js", "mjs", "cjs", "json", "md", "sh", "ps1", "swift", "py", "yml", "yaml", "txt", "css", "html", "jxa", "svg"];
  await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    const c = chance(SEED + i), { rnd, int, pick } = c, repo = path.join(dir, String(i)), word = (n) => Array.from({ length: n }, () => pick([...letters])).join(""), want = [], secrets = [];
    put(path.join(repo, "scripts/check-privacy.mjs"), fs.readFileSync(path.join(REPO, "scripts/check-privacy.mjs"), "utf8"));
    const kinds = { "hardcoded-user-path": () => ["", "Users", word(8), "x"].join("/"), "private-lan-ip": () => (rnd() < 0.5 ? [192, 168, int(255), int(255)] : [10, int(255), int(255), int(255)]).join("."), "secret-token": () => pick(["sk-", "ghp_", "gho_", "glpat-"]) + word(30) };
    for (const [n, ext] of EXT.entries()) {
      const rel = `${ext === "svg" ? "docs/" : pick(["", "docs/", "overlay/mods/a/", "tests/"])}f${n}.${ext}`, lines = Array.from({ length: 1 + int(20) }, () => word(int(12)));
      if (i && rnd() < 0.6) { const kind = pick(Object.keys(kinds)), secret = kinds[kind](), at = int(lines.length); lines[at] = `${word(3)} "${secret}"`; want.push(`${rel}:${at + 1} [${kind}]`); secrets.push(secret); }
      put(path.join(repo, rel), lines.join("\n"));
    }
    const r = await run(process.execPath, [path.join(repo, "scripts/check-privacy.mjs")]), found = r.out.split("\n").filter((l) => l.startsWith("  - ")).map((l) => l.slice(4).trim());
    assert.deepEqual([r.code, found.sort()], [want.length ? 1 : 0, want.sort()], `seed ${SEED + i}\n${r.out}`);
    for (const s of secrets) assert.ok(!r.out.includes(s.slice(-8)), `seed ${SEED + i}: it prints what it found`);
  }));
});

test("IN10: each copy of a shared file is known, so that one that differs is found, in whatever mod", (t) => {
  const SEED = 0x1010, { int } = chance(SEED), dir = box(t, "mirrors"), mods = path.join(REPO, "overlay/mods"), names = new Map(SHARED_MIRRORS.map((g) => [path.basename(g.source), g]));
  const copies = fs.readdirSync(mods).flatMap((m) => fs.readdirSync(path.join(mods, m)).filter((f) => names.has(f) && !/^(core|engine)\.js$/.test(f)).map((f) => `overlay/mods/${m}/${f}`)).concat("overlay/mods/file-editor/docview-core.js", "overlay/mods/file-editor/docview-engine.js");
  for (const rel of new Set([...copies, ...SHARED_MIRRORS.flatMap((g) => [g.source, ...g.mirrors])])) put(path.join(dir, rel), fs.readFileSync(path.join(REPO, rel), "utf8"));
  assert.deepEqual(checkSharedMirrors(dir), []);
  for (const rel of copies) {
    const file = path.join(dir, rel), text = fs.readFileSync(file, "utf8"), at = int(text.length), source = [...names.values()].some((g) => g.source === rel);
    fs.writeFileSync(file, `${text.slice(0, at)}~${text.slice(at)}`);
    const found = checkSharedMirrors(dir).map((d) => d.mirror);
    assert.ok(source ? found.length > 0 : found.length === 1 && found[0] === rel, `seed ${SEED}: a change at ${at} in ${rel} goes unseen: ${found}`);
    fs.writeFileSync(file, text);
  }
});

test("IN11: an install puts each file of the workbench in place, also one that has the size and the time of the old one, has Herdr check each mod, and leaves the person's files alone", POSIX, async (t) => {
  const SEED = 0x1011, dir = box(t, "copy");
  await Promise.all(Array.from({ length: 6 }, async (_, i) => {
    const c = chance(SEED + i), { rnd, int, pick, some } = c, at = path.join(dir, String(i)), { repo } = scripted(at), home = path.join(at, "home"), app = path.join(home, "app"), bin = path.join(at, "bin"), log = path.join(at, "log"), theirs = {};
    fs.rmSync(path.join(repo, "overlay/mods/m1"), { recursive: true });
    const mods = some(["alpha", "beta", "new mod", "scheduler", "x-1", "z"], 0.6).concat("last"), when = new Date(2026, 0, 1);
    for (const m of mods) for (const f of ["main.js", ...some(["mod.json", "a b.js", "lib/x.js"])]) {
      const rel = `mods/${m}/${f}`, text = String(1e6 + int(1e6)), old = rnd() < 0.7;
      put(path.join(repo, "overlay", rel), text); if (old) put(path.join(app, rel), pick([String(1e6 + int(1e6)), text, "other length"]));
      if (rnd() < 0.6) for (const root of [path.join(repo, "overlay"), app]) if (fs.existsSync(path.join(root, rel))) fs.utimesSync(path.join(root, rel), when, when);
    }
    for (const f of ["settings.json", "keys.json"]) put(path.join(repo, "overlay", f), '{"ours":1}');
    for (const f of ["settings.json", "keys.json", "mods/mine/main.js", "data/scheduler/jobs.json", ...some(mods).map((m) => `mods/${m}/theirs.txt`)]) { theirs[f] = `their ${f}`; put(path.join(app, f), theirs[f]); }
    fs.mkdirSync(bin); fs.writeFileSync(log, "");
    put(path.join(bin, "node"), "#!/bin/bash\nexit 0\n", 0o755); put(path.join(bin, "pkill"), "#!/bin/bash\n", 0o755);
    put(path.join(bin, "herdr-app"), `#!/bin/bash\necho "$*" >> '${log}'\n`, 0o755);
    const r = await run("/bin/bash", [path.join(repo, "install.sh"), "--skip-tests", "--target", app], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, HERDR_LOCKED_EXEC: "1" } }), what = `seed ${SEED + i}: ${mods}`;
    assert.equal(r.code, 0, `${what}\n${r.out}`);
    const now = tree(app), ours = tree(path.join(repo, "overlay")), text = (x) => x?.slice(x.indexOf(" ") + 1);
    for (const [f, x] of Object.entries(ours)) if (!/^(settings|keys)\.json$/.test(f)) assert.equal(text(now[f]), text(x), `${what}: ${f} is the old one`);
    for (const [f, x] of Object.entries(theirs)) assert.equal(text(now[f]), x, `${what}: ${f} is the person's`);
    assert.deepEqual(fs.readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("check ")).sort(), mods.map((m) => `check ${app}/mods/${m}`).sort(), `${what}: what Herdr checks`);
  }));
});

test("IN12: each script of the repository that is a program does the same through a symlinked folder", { skip: process.platform === "win32" && "links need a right of their own there" }, async (t) => {
  const dir = box(t, "scripts"), link = path.join(dir, "linked");
  fs.symlinkSync(REPO, link);
  const programs = fs.readdirSync(path.join(REPO, "scripts")).filter((f) => f.endsWith(".mjs") && /argv\[1\]/.test(fs.readFileSync(path.join(REPO, "scripts", f), "utf8")));
  assert.ok(programs.length > 5, String(programs));
  await Promise.all(programs.map(async (f) => {
    const [direct, linked] = await Promise.all([REPO, link].map((root) => run(process.execPath, [path.join(root, "scripts", f)], { cwd: dir, env: { ...process.env, HERDR_APP_HOME: path.join(dir, "none") } })));
    assert.ok(direct.code || direct.out, `${f} is no program`);
    assert.deepEqual([linked.code, Boolean(linked.out)], [direct.code, Boolean(direct.out)], f);
  }));
});
