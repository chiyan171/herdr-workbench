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

test("IN1: whatever a person has, does and undoes, and wherever an install, a way back or an uninstall is cut off, their own things stay, each step is done whole or not at all, and the way back is exact", (t) => {
  const SEED = 0x1001, seen = {};
  for (let round = 0; round < 8; round++) {
    const c = chance(SEED + round), { rnd, int, pick, some } = c, dir = box(t, "install"), app = path.join(dir, "app"), log = [];
    const words = () => `${pick(["a", "b", "c"])}${int(1e6)}\n`, what = () => `seed ${SEED + round}: ${log.join(", ")}`;
    // Three versions of the workbench, with other mods in each.
    const overlays = ["v0", "v1", "v2"].map((v) => {
      const root = path.join(dir, v), mods = some(MODS, 0.7);
      for (const m of mods.length ? mods : ["m1"]) for (const f of ["main.js", ...some(["mod.json", "lib/x.js", "run.mjs"])]) put(path.join(root, "mods", m, f), words(), f === "run.mjs" ? 0o755 : 0o644);
      put(path.join(root, LAYOUT), JSON.stringify({ id: v }));
      put(path.join(root, "settings.json"), JSON.stringify({ theme: "ours", zoom: 9, layouts: { "herdr-powertools": { pane_gaps: "4" } } }));
      put(path.join(root, "keys.json"), JSON.stringify({ global: Object.fromEntries(some(["cmd-1", "cmd-2", "cmd-n", "cmd-w"], 0.7).map((k) => [k, k === "cmd-n" ? "spaces-sidebar.new-space" : k === "cmd-w" ? "tabs-names.close-tab" : "ours.x"])) }));
      return { root, mods: fs.readdirSync(path.join(root, "mods")) };
    });
    // What the person has: settings, keys, mods of their own, also one with a name of ours, and the data of the tools.
    fs.mkdirSync(app);
    if (rnd() < 0.7) put(path.join(app, "settings.json"), JSON.stringify({ theme: pick(["dark", "light"]), zoom: int(9), ...(rnd() < 0.5 && { layouts: { main: { x: 1 }, "herdr-powertools": { pane_gaps: "8" } } }) }));
    if (rnd() < 0.7) put(path.join(app, "keys.json"), JSON.stringify({ global: { "cmd-1": "mine.y", ...(rnd() < 0.5 && { "cmd-n": pick(["space.new", "mine.z"]) }) }, "mod:mine": { "cmd-9": "mine.q" } }));
    if (rnd() < 0.7) put(path.join(app, "shared.json"), JSON.stringify({ layout: pick(["main", "custom"]), seen: int(9) }));
    if (rnd() < 0.3) put(path.join(app, LAYOUT), "theirs");
    for (const m of some(["m1", "m2", "session-park"], 0.3)) put(path.join(app, "mods", m, "main.js"), `their ${m}`);
    put(path.join(app, "mods/mine/main.js"), "mine");
    for (const f of ["data/prompt-manager/store.json", "data/scheduler/jobs.json", "data/web-viewer/history.json"]) put(path.join(app, f), words());

    let gens = [], base = new Map(), ghost = 4_000_000 + round * 1000;
    const part = (now, rel) => Object.fromEntries(Object.entries(now).filter(([f]) => f === rel || f.startsWith(`${rel}/`)));
    const swap = (now, old) => { const next = { ...now }; for (const [rel, files] of old) { for (const f of Object.keys(part(next, rel))) delete next[f]; Object.assign(next, files); } return next; };
    // The app's own file says which layout is in use. The one the person had comes back when the workbench or its layout is gone.
    let had;
    const state = () => { const now = tree(app); if (now["shared.json"]) { const { "herdr-workbench.layoutBefore": _, ...rest } = json(path.join(app, "shared.json")); now["shared.json"] = JSON.stringify(rest); } return now; };
    const layoutBack = (now, stays) => { const s = now["shared.json"] && JSON.parse(now["shared.json"]); return s?.layout !== "herdr-powertools" || stays && now[LAYOUT] ? now : { ...now, "shared.json": JSON.stringify({ ...s, layout: had ?? (now[LAYOUT] ? s.layout : "main") }) }; };
    const install = (o, options) => {
      const { id } = lib.createGenerationSnapshot(app, o.root, null, { ...options, beginInstallTx: true });
      for (const sub of ["mods", "layouts"]) (function copy(at) { fs.mkdirSync(path.join(app, at), { recursive: true }); for (const e of fs.readdirSync(path.join(o.root, at), { withFileTypes: true })) { const rel = `${at}/${e.name}`; if (e.isDirectory()) copy(rel); else { fs.writeFileSync(path.join(app, rel), fs.readFileSync(path.join(o.root, rel))); fs.chmodSync(path.join(app, rel), fs.statSync(path.join(o.root, rel)).mode & 0o777); } } })(sub);
      lib.mergeInstallConfigs({ targetDir: app, overlayDir: o.root, platform: "darwin" });
      lib.writeRuntimeEnvironment(app);
      lib.commitInstallTx(app, id, options);
      return { ok: true };
    };
    for (let i = 0; i < 16; i++) {
      // In some rounds there are more installs than ways back are kept.
      const act = round % 8 === 7 && i < 13 ? "install" : pick(["install", "install", "install", "install", "back", "back", "uninstall", "edit", "edit"]), before = state();
      if (act === "edit") {
        log.push("edit");
        const s = json(path.join(app, "settings.json")) ?? {}, k = json(path.join(app, "keys.json")) ?? {};
        pick([() => put(path.join(app, "settings.json"), JSON.stringify({ ...s, theme: words(), extra: int(99) })), () => put(path.join(app, "keys.json"), JSON.stringify({ ...k, global: { ...k.global, "cmd-1": `mine.${int(99)}`, "cmd-3": "mine.three" } })),
          () => put(path.join(app, "mods/mine/main.js"), words()), () => put(path.join(app, "data/scheduler/jobs.json"), words())])();
        continue;
      }
      const o = pick(overlays), heldLockPid = ++ghost, fault = act !== "install" && rnd() < 0.3 ? 1 + int(4) : 0, at = rnd() < 0.45 ? int(rnd() < 0.5 ? 30 : 160) : Infinity;
      log.push(`${act}${act === "install" ? ` ${path.basename(o.root)}` : ""}${fault ? ` (fails at ${fault})` : ""}${at < Infinity ? ` (dies at ${at})` : ""}`);
      lib.acquireTargetLock(app, { ownerPid: heldLockPid, timeoutMs: 0 }); // also from one that died with it
      const run = cutOff(at, () => act === "install" ? install(o, { heldLockPid }) : act === "back" ? lib.rollbackLatestGeneration(app, { heldLockPid, faultAfterSwaps: fault }) : lib.uninstallWorkbench(app, o.root, { heldLockPid, faultAfterSwaps: fault }));
      if (run.dead) { // it may die again while it mends that
        const next = ++ghost;
        while (cutOff(rnd() < 0.3 ? int(20) : Infinity, () => { lib.releaseTargetLock(app, { ownerPid: heldLockPid }); lib.acquireTargetLock(app, { ownerPid: next, timeoutMs: 0 }); lib.recoverInterruptedTx(app); }).dead);
        lib.releaseTargetLock(app, { ownerPid: next });
      } else lib.releaseTargetLock(app, { ownerPid: heldLockPid });
      seen[`${act}${run.dead ? " cut off" : fault ? " failed" : ""}`] = (seen[`${act}${run.dead ? " cut off" : fault ? " failed" : ""}`] ?? 0) + 1;
      const now = state(), same = (a, b) => { try { assert.deepEqual(a, b); return true; } catch { return false; } };
      if (act === "install") {
        const rels = [...new Set([...MANAGED, ...o.mods.map((m) => `mods/${m}`), "mods/session-park"])];
        const layout = json(path.join(app, "shared.json"))?.layout, done = o.mods.every((m) => Object.entries(tree(path.join(o.root, "mods", m))).every(([f, x]) => now[`mods/${m}/${f}`] === x)) && now[LAYOUT] === tree(o.root)[LAYOUT] && layout === "herdr-powertools";
        if (run.dead && same(now, before)) continue;
        if (!done) assert.deepEqual(now, before, `${what()}: it is neither there nor undone`);
        const was = (f) => before[f] ? JSON.parse(before[f].slice(4)) : {}, s = json(path.join(app, "settings.json")), k = json(path.join(app, "keys.json"));
        for (const [key, v] of Object.entries(was("settings.json"))) if (key !== "layouts") assert.deepEqual(s[key], v, `${what()}: the setting ${key}`); else for (const [name, x] of Object.entries(v)) assert.deepEqual(s.layouts[name], x, `${what()}: the layout ${name}`);
        for (const [scope, keys] of Object.entries(was("keys.json"))) for (const [key, v] of Object.entries(keys)) if (!/^(space\.new|tab\.close)$/.test(v)) assert.equal(k[scope]?.[key], v, `${what()}: the key ${key}`);
        const known = [...rels, ...MODS.map((m) => `mods/${m}`), "shared.json"], rest = (x) => Object.fromEntries(Object.entries(x).filter(([f]) => !known.some((r) => f === r || f.startsWith(`${r}/`))));
        assert.deepEqual(rest(now), rest(before), `${what()}: what is not ours`);
        const was0 = before["shared.json"] && JSON.parse(before["shared.json"]).layout;
        if (was0 !== layout) had = was0;
        gens.push(rels.map((rel) => [rel, part(before, rel)]));
        for (const rel of rels) if (!base.has(rel)) base.set(rel, part(before, rel));
        if (gens.length > 10) gens.splice(1, 1); // the first one and the last nine
      } else {
        const want = !gens.length ? before : act === "back" ? layoutBack(swap(before, gens.at(-1)), gens.length > 1) : layoutBack(swap(before, base), false);
        if (run.dead ? same(now, before) && !same(now, want) : fault && !run.value.ok) { assert.deepEqual(now, before, `${what()}: half undone`); continue; }
        assert.deepEqual(now, want, `${what()}: not as it was`);
        if (!run.dead) assert.equal(run.value.ok, act === "uninstall" || gens.length > 0, `${what()}: ${run.value.error}`);
        if (run.dead && same(before, want) && fs.existsSync(path.join(app, "data/herdr-recovery/baseline.json")) && (act === "uninstall" || fs.readdirSync(path.join(app, "data/herdr-recovery/generations")).filter((g) => /^\d/.test(g)).length === gens.length)) continue; // nothing to see, and it was not done
        if (act === "back") { gens.pop(); if (!gens.length) base = new Map(); } else { gens = []; base = new Map(); }
      }
      const kept = path.join(app, "data/herdr-recovery/generations");
      assert.equal(fs.existsSync(kept) ? fs.readdirSync(kept).filter((g) => /^\d/.test(g)).length : 0, gens.length, `${what()}: ways back that are kept`);
    }
  }
  for (const k of ["install", "install cut off", "back", "back cut off", "back failed", "uninstall", "uninstall cut off"]) assert.ok(seen[k] > 1, `${k}: ${JSON.stringify(seen)}`);
});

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
  const cases = Array.from({ length: 12 }, (_, i) => i);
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
  assert.ok(seen.blocked > 2 && seen.went > 2, JSON.stringify(seen));
});

test("IN4: an update, a way back and an uninstall end the programs of this Herdr and of no other, and its login item goes only with its program", POSIX, async (t) => {
  const SEED = 0x1004, dir = box(t, "stop"), { repo } = scripted(dir), label = "dev.herdr.workbench.scheduler";
  const OURS = ["mods/browser-annotator/annotator-daemon.mjs", "mods/docview/docview-daemon.mjs", "mods/file-editor/html-daemon.mjs", "mods/session-manager/session-daemon.mjs", "mods/scheduler/scheduler-daemon.mjs", "data/web-viewer/herdr-webview", "data/docview/herdr-docrender", "data/docview/herdr-loconvert"];
  await Promise.all(Array.from({ length: 4 }, async (_, lane) => { for (let i = lane; i < 16; i += 4) {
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

test("IN7: on Windows nobody gets a key of the Mac from us, and each key a person made stays; the health check names nothing that is for the Mac", async (t) => {
  const SEED = 0x1007, ours = json(path.join(REPO, "overlay/keys.json")), macs = Object.entries(ours).flatMap(([scope, keys]) => Object.entries(keys).filter(([k]) => /(^|-)cmd(-|$)/.test(k)).map(([k, v]) => [scope, k, v]));
  assert.ok(macs.length > 20);
  for (let i = 0; i < 200; i++) {
    const { rnd, pick, some } = chance(SEED + i), mine = {}, old = {};
    // Keys of their own, some on a combination of ours, and some that an earlier install had put there.
    if (rnd() < 0.9) for (const [scope, k] of some(macs, 0.1)) (mine[scope] ??= {})[k] = `mine.${k}`;
    for (const k of some(["ctrl-shift-r", "ctrl-o", "f9", "alt-x"])) (mine.global ??= {})[k] = `mine.${k}`;
    for (const [scope, k, v] of some(macs, rnd() < 0.5 ? 0.5 : 0)) if (!mine[scope]?.[k]) (old[scope] ??= {})[k] = v;
    const cur = {}; for (const s of new Set([...Object.keys(mine), ...Object.keys(old)])) cur[s] = { ...old[s], ...mine[s] };
    const out = lib.mergeKeys(Object.keys(cur).length ? cur : null, ours, { platform: "win32" }), what = `seed ${SEED + i}: ${JSON.stringify(cur)}`;
    for (const [scope, keys] of Object.entries(out)) for (const [k, v] of Object.entries(keys)) if (/(^|-)cmd(-|$)/.test(k)) assert.equal(v, mine[scope]?.[k], `${what}: ${scope} ${k}`);
    for (const [scope, keys] of Object.entries(mine)) for (const [k, v] of Object.entries(keys)) assert.equal(out[scope]?.[k], v, `${what}: ${k}`);
  }
  const dir = box(t, "doctor"), bins = ["node", "herdr-app", "rg", "terminal-browser", "pdftoppm", "soffice", "gh", "glab", "hb", "magick"];
  for (let i = 0; i < 12; i++) {
    const { some } = chance(SEED + i), bin = path.join(dir, String(i)); fs.mkdirSync(bin);
    const has = some(bins); for (const b of has) put(path.join(bin, `${b}.exe`), "", 0o755);
    const r = await runDoctor({ targetDir: path.join(dir, "none"), pathEnv: bin, extraDirs: [], platform: "win32", arch: "x64" });
    for (const x of r.checks) {
      assert.doesNotMatch(`${x.detail} ${x.fix ?? ""}`, /\bbrew\b|bash install\.sh|xcode-select/, `seed ${SEED + i}, with ${has}: ${x.id}`);
      if (x.bin && bins.includes(x.bin)) assert.equal(Boolean(x.path), has.includes(x.bin), `seed ${SEED + i}: ${x.id}`);
    }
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

test("IN9b: in a repository the check reads what git has or would take, and not what git ignores", async (t) => {
  const dir = box(t, "privacy-git"), secret = ["", "Users", "somebody", "x"].join("/");
  // Without the variables a hook gets from git, which would point at the real repository, and without the person's own ignore list.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), GIT_CONFIG_GLOBAL: os.devNull };
  const check = async (name, work, want) => {
    const repo = path.join(dir, name), git = (...args) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: 10000, env }); assert.equal(r.status, 0, `${name}: git ${args.join(" ")}\n${r.stderr}`); };
    put(path.join(repo, "scripts/check-privacy.mjs"), fs.readFileSync(path.join(REPO, "scripts/check-privacy.mjs"), "utf8"));
    git("init", "-q");
    work((rel, text = secret) => put(path.join(repo, rel), text), git, repo);
    const r = await run(process.execPath, [path.join(repo, "scripts/check-privacy.mjs")], { env });
    assert.deepEqual([r.code, r.out.split("\n").filter((l) => l.startsWith("  - ")).map((l) => l.slice(4)).sort()], [want.length ? 1 : 0, want.map((rel) => `${rel}:1 [hardcoded-user-path]`).sort()], `${name}\n${r.out}`);
  };
  await check("gitignore", (file) => { file(".gitignore", "local/\n"); file("local/a.md"); }, []);
  await check("info-exclude", (file) => { file(".git/info/exclude", "GEMINI.md\n"); file("GEMINI.md"); }, []);
  await check("forced", (file, git) => { file(".gitignore", "local/\n"); file("local/a.md"); git("add", "-f", "local/a.md"); }, ["local/a.md"]);
  await check("untracked", (file) => file("new.md"), ["new.md"]);
  await check("space", (file, git) => { file("a b.md"); file("c d é.md"); git("add", "a b.md"); }, ["a b.md", "c d é.md"]);
  await check("deleted", (file, git, repo) => { file("gone.md"); git("add", "gone.md"); fs.rmSync(path.join(repo, "gone.md")); }, []);
  if (process.platform !== "win32") {
    await check("symlink-bad", (_file, git, repo) => {
      fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
      fs.symlinkSync(`${secret}/missing.md`, path.join(repo, "docs/guide.md"));
      fs.symlinkSync(`${secret}/bin`, path.join(repo, "tool-link"));
      git("add", "docs/guide.md", "tool-link");
    }, ["docs/guide.md", "tool-link"]);
    await check("symlink-safe", (_file, git, repo) => {
      fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
      fs.symlinkSync("../README.md", path.join(repo, "docs/safe.md"));
      git("add", "docs/safe.md");
    }, []);
    const nonGit = path.join(dir, "non-git-symlink");
    put(path.join(nonGit, "scripts/check-privacy.mjs"), fs.readFileSync(path.join(REPO, "scripts/check-privacy.mjs"), "utf8"));
    fs.mkdirSync(path.join(nonGit, "docs"), { recursive: true });
    fs.symlinkSync(`${secret}/missing.md`, path.join(nonGit, "docs/guide.md"));
    fs.symlinkSync("../README.md", path.join(nonGit, "docs/safe.md"));
    const nr = await run(process.execPath, [path.join(nonGit, "scripts/check-privacy.mjs")], { env });
    assert.deepEqual([nr.code, nr.out.split("\n").filter((l) => l.startsWith("  - ")).map((l) => l.slice(4))], [1, ["docs/guide.md:1 [hardcoded-user-path]"]], `non-git-symlink\n${nr.out}`);
  }
});

test("IN10: each copy of a shared file is known, so that one that differs is found, in whatever mod", (t) => {
  const SEED = 0x1010, { int } = chance(SEED), dir = box(t, "mirrors"), mods = path.join(REPO, "overlay/mods"), names = new Set(SHARED_MIRRORS.map((g) => path.basename(g.source))), sources = new Set(SHARED_MIRRORS.map((g) => g.source));
  const copies = fs.readdirSync(mods).flatMap((m) => fs.readdirSync(path.join(mods, m)).filter((f) => names.has(f) && !/^(core|engine)\.js$/.test(f)).map((f) => `overlay/mods/${m}/${f}`)).concat("overlay/mods/file-editor/docview-core.js");
  for (const rel of new Set([...copies, ...SHARED_MIRRORS.flatMap((g) => [g.source, ...g.mirrors])])) put(path.join(dir, rel), fs.readFileSync(path.join(REPO, rel), "utf8"));
  assert.deepEqual(checkSharedMirrors(dir), []);
  // A few that differ at a time, and each of them once. A changed source shows in its copies.
  const left = copies.filter((rel) => !sources.has(rel));
  while (left.length) {
    const changed = Array.from({ length: Math.min(left.length, 1 + int(9)) }, () => left.splice(int(left.length), 1)[0]).map((rel) => { const file = path.join(dir, rel), text = fs.readFileSync(file, "utf8"), at = int(text.length); fs.writeFileSync(file, `${text.slice(0, at)}~${text.slice(at)}`); return { rel, file, text, at }; });
    assert.deepEqual(checkSharedMirrors(dir).map((d) => d.mirror).sort(), changed.map((c) => c.rel).sort(), `seed ${SEED}: changed ${changed.map((c) => `${c.rel} at ${c.at}`)}`);
    for (const { file, text } of changed) fs.writeFileSync(file, text);
  }
  for (const rel of sources) if (copies.includes(rel)) fs.appendFileSync(path.join(dir, rel), "~");
  const known = checkSharedMirrors(dir).map((d) => d.mirror);
  for (const { source, mirrors } of SHARED_MIRRORS) if (copies.includes(source)) assert.ok(mirrors.every((m) => known.includes(m)), `${source} is changed and ${mirrors} are not said to differ: ${known}`);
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
  // Alone in its folder a program has little to do, or fails at once. One that takes itself for imported says nothing and ends well.
  const dir = box(t, "scripts"), root = path.join(dir, "repo"), link = path.join(dir, "linked");
  fs.cpSync(path.join(REPO, "scripts"), path.join(root, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(root, "overlay/mods"), { recursive: true });
  fs.symlinkSync(root, link);
  const programs = fs.readdirSync(path.join(REPO, "scripts")).filter((f) => f.endsWith(".mjs") && /argv\[1\]/.test(fs.readFileSync(path.join(REPO, "scripts", f), "utf8")));
  assert.ok(programs.length > 5, String(programs));
  await Promise.all(programs.map(async (f) => {
    const [direct, linked] = await Promise.all([root, link].map((at) => run(process.execPath, [path.join(at, "scripts", f)], { cwd: dir, env: { ...process.env, HERDR_APP_HOME: path.join(dir, "none") } })));
    assert.ok(direct.code || direct.out, `${f} is no program`);
    assert.deepEqual([linked.code, Boolean(linked.out)], [direct.code, Boolean(direct.out)], f);
  }));
});

test("IN13: whatever home a person has, a bench leaves the web data of its host in none of it, and nothing behind", POSIX, async (t) => {
  const SEED = 0x1013, dir = box(t, "bench"), app = path.join(dir, "app"), host = path.join(app, "data/web-viewer/herdr-webview");
  // Stands in for the host: it keeps its data where macOS would, says that it is there, and answers nothing, which ends the bench.
  put(host, `#!/bin/sh\nhome=\${CFFIXED_USER_HOME:-$HOME}; mkdir -p "$home/Library/WebKit"; echo "$home" >> "$NOTES"; echo '{"port":1,"token":"x"}' > "$1"\n`, 0o755);
  const benches = [["bench-web-open.mjs", host], ...(process.platform === "darwin" ? [["bench-smoke.mjs", "--target", app]] : [])];
  await Promise.all(Array.from({ length: 8 }, async (_, i) => {
    const { rnd, pick } = chance(SEED + i), at = (f) => path.join(dir, `${f}${i}`), home = at(pick(["home", "my home ", "家"])), other = at("other"), notes = at("notes"), tmp = at("tmp"), [script, ...args] = benches[i % benches.length];
    for (const d of [home, other, tmp]) fs.mkdirSync(d);
    const env = { ...process.env, HOME: home, TMPDIR: tmp, NOTES: notes }, given = rnd() < 0.5;
    delete env.CFFIXED_USER_HOME; if (given) env.CFFIXED_USER_HOME = other;
    const r = await run(process.execPath, [path.join(REPO, "scripts", script), ...args], { cwd: dir, env }), what = `seed ${SEED + i}: ${script}, home ${path.basename(home)}${given ? ", another one given" : ""}\n${r.out}`;
    const used = fs.readFileSync(notes, "utf8").trim().split("\n");
    assert.equal(used.length, 1, `${what}: the host is started once`);
    assert.deepEqual([home, other].map((d) => fs.readdirSync(d, { recursive: true })), [[], []], `${what}: web data in the home of the person`);
    assert.ok(used[0].startsWith(`${tmp}/`) && !fs.existsSync(used[0]), `${what}: ${used[0]} stays`);
  }));
});
