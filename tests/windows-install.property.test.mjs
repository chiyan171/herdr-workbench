import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const repo = path.resolve(import.meta.dirname, "..");
const modes = { "dry-run": "-DryRun", install: "", rollback: "-Rollback", uninstall: "-Uninstall" };

function pickWindowsPowerShell() {
  for (const bin of ["pwsh", "powershell.exe"]) {
    try {
      execFileSync(bin, ["-NoProfile", "-Command", "exit 0"], { timeout: 5000, stdio: "ignore" });
      return bin;
    } catch {}
  }
  return "powershell.exe";
}

const winShell = process.platform === "win32" ? pickWindowsPowerShell() : null;

function run(mode, target) {
  const args = process.platform === "win32"
    ? [winShell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(repo, "install.ps1"), "-Target", target, ...[modes[mode]].filter(Boolean)]]
    : [process.execPath, [path.join(repo, "scripts/install-overlay.mjs"), mode, target]];
  return JSON.parse(execFileSync(...args, { encoding: "utf8", timeout: 60000, stdio: "pipe" }));
}

test("Windows installer plans without writes, installs, upgrades, rolls back, and uninstalls without removing user data", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-install-"));
  const target = path.join(temp, "Herdr preview 环境");
  const layout = path.join(target, "layouts/herdr-powertools.json");
  const settingsFile = path.join(target, "settings.json");
  const keysFile = path.join(target, "keys.json");
  const userMod = path.join(target, "mods/git-panel/main.js");
  const userData = path.join(target, "data/personal.txt");
  try {
    assert.equal(run("dry-run", target).layout, "herdr-powertools");
    assert.equal(fs.existsSync(target), false);
    fs.mkdirSync(path.dirname(userMod), { recursive: true });
    fs.mkdirSync(path.dirname(userData), { recursive: true });
    fs.writeFileSync(settingsFile, "{broken config\n");
    assert.throws(() => run("install", target), /Invalid JSON/);
    assert.equal(fs.readFileSync(settingsFile, "utf8"), "{broken config\n");
    assert.equal(fs.existsSync(layout), false);
    const redirected = path.join(temp, "outside");
    fs.mkdirSync(redirected);
    const layouts = path.dirname(layout);
    fs.symlinkSync(redirected, layouts, process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => run("install", target), /symbolic link or junction/);
    assert.deepEqual(fs.readdirSync(redirected), []);
    fs.rmSync(layouts, { recursive: true });
    fs.writeFileSync(settingsFile, '{"zoom":1.2,"appearance":"dark"}\n');
    fs.writeFileSync(keysFile, '{"global":{"cmd-k":"custom.action"}}\n');
    fs.writeFileSync(userMod, "// pre-existing mod\n");
    fs.writeFileSync(userData, "user data\n");
    const first = run("install", target);
    assert.ok(first.generation && fs.existsSync(layout));
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, "utf8")).zoom, 1.2);
    assert.equal(JSON.parse(fs.readFileSync(keysFile, "utf8")).global["cmd-k"], "custom.action");
    assert.equal(JSON.parse(fs.readFileSync(path.join(target, "data/herdr-workbench/runtime-env.json"), "utf8")).platform, process.platform);
    const current = fs.readFileSync(userMod, "utf8");
    assert.notEqual(current, "// pre-existing mod\n");
    fs.writeFileSync(userMod, "// before upgrade\n");
    assert.notEqual(run("install", target).generation, first.generation);
    assert.equal(fs.readFileSync(userMod, "utf8"), current);
    assert.equal(run("rollback", target).ok, true);
    assert.equal(fs.readFileSync(userMod, "utf8"), "// before upgrade\n");
    assert.equal(run("uninstall", target).ok, true);
    assert.equal(fs.readFileSync(userMod, "utf8"), "// pre-existing mod\n");
    assert.equal(fs.readFileSync(settingsFile, "utf8"), '{"zoom":1.2,"appearance":"dark"}\n');
    assert.equal(fs.readFileSync(keysFile, "utf8"), '{"global":{"cmd-k":"custom.action"}}\n');
    assert.equal(fs.readFileSync(userData, "utf8"), "user data\n");
    assert.equal(fs.existsSync(layout), false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
