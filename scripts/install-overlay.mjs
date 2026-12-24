#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  acquireTargetLock, commitInstallTx, createGenerationSnapshot, mergeInstallConfigs,
  recoverInterruptedTx, releaseTargetLock, rollbackLatestGeneration, uninstallWorkbench,
  writeRuntimeEnvironment,
} from "./install-lib.mjs";
import { agentGuide } from "../overlay/mods/powertools-settings/agent-guide.mjs";
import { daemonBaseUrl } from "../overlay/mods/file-editor/platform-runtime.js";

const overlay = path.resolve(import.meta.dirname, "../overlay");

function rejectRedirectedPath(target) {
  if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Refusing to write through a symbolic link or junction: ${target}`);
  }
}

/** Ends the daemons that run the old code (the scheduler has its own way). The mod that needs one starts it again, with the new. */
async function stopDaemons(target) {
  for (const [file, header] of [
    ["session-manager/daemon.json", "x-herdr-token"], ["file-editor-preview/html-daemon.json", "x-herdr-token"],
    ["docview/daemon.json", "x-docview-token"], ["browser-annotator/daemon.json", "x-annotator-token"],
  ]) {
    const state = path.join(target, "data", file);
    let pid = 0;
    try {
      const st = JSON.parse(fs.readFileSync(state, "utf8"));
      const ask = async (ep, method) => (await fetch(`${daemonBaseUrl(st)}${ep}`, { method, headers: { [header]: st.token }, signal: AbortSignal.timeout(3000) })).json();
      // The number in the file may be any program's by now, but only the daemon knows the token.
      pid = Number((await ask("/health", "GET")).pid) || 0;
      if (!(await ask("/shutdown", "POST")).ok) throw new Error("it cannot be asked to end");
    } catch {
      if (!pid) continue; // there is none
      try { process.kill(pid); } catch (e) { console.error(`${path.dirname(file)} still runs the old code (process ${pid}: ${e.message}). Restart Herdr.`); continue; }
    }
    fs.rmSync(state, { force: true });
  }
}

function install(target) {
  const { ownerPid } = acquireTargetLock(target);
  const options = { heldLockPid: ownerPid };
  try {
    for (const name of ["settings.json", "keys.json", "data/browser-annotator/web-prefs.json"]) {
      const file = path.join(target, name);
      if (!fs.existsSync(file)) continue;
      const text = fs.readFileSync(file, "utf8");
      let current;
      try { current = JSON.parse(text); }
      catch { throw new Error(`Invalid JSON in ${file}`); }
      if (!current || Array.isArray(current) || typeof current !== "object") {
        throw new Error(`Expected a JSON object in ${file}`);
      }
    }
    const { id } = createGenerationSnapshot(target, overlay, null, { ...options, beginInstallTx: true });
    try {
      for (const folder of ["mods", "layouts"]) {
        fs.cpSync(path.join(overlay, folder), path.join(target, folder), {
          recursive: true,
          filter(src, dest) {
            rejectRedirectedPath(src);
            rejectRedirectedPath(dest);
            return path.basename(src) !== ".DS_Store";
          },
        });
      }
      mergeInstallConfigs({ targetDir: target, overlayDir: overlay });
      writeRuntimeEnvironment(target);
      commitInstallTx(target, id, options);
      return { ok: true, generation: id };
    } catch (error) {
      recoverInterruptedTx(target);
      throw error;
    }
  } finally {
    releaseTargetLock(target, { ownerPid });
  }
}

/** Ends the scheduler that runs the old code. Herdr starts it again within a minute, with the new. */
async function stopScheduler(target) {
  try {
    const { host, port, token } = JSON.parse(fs.readFileSync(path.join(target, "data/scheduler/daemon.json"), "utf8"));
    await fetch(`http://${host}:${port}/shutdown`, { method: "POST", headers: { "x-sched-token": token }, signal: AbortSignal.timeout(5000) });
  } catch {} // there is none
}

const [mode, target, option] = process.argv.slice(2);
try {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 5)) throw new Error("Node.js 22.5 or later is required.");
  if (!path.isAbsolute(target || "")) throw new Error("An absolute Herdr config directory is required.");
  const layout = "herdr-powertools";
  if (!fs.existsSync(path.join(overlay, "layouts", `${layout}.json`))) throw new Error("Workbench overlay is missing.");
  if (["install", "rollback", "uninstall"].includes(mode)) {
    for (const relative of ["mods", "layouts", "data", "data/browser-annotator", "data/herdr-workbench", "data/herdr-recovery"]) {
      rejectRedirectedPath(path.join(target, relative));
    }
  }
  let result;
  switch (mode) {
    case "dry-run":
      result = { ok: true, dryRun: true, target, layout, mods: fs.readdirSync(path.join(overlay, "mods"), { withFileTypes: true }).filter((e) => e.isDirectory()).length };
      break;
    case "install":
      result = { ...install(target), target, layout };
      // The workbench is in place by now, whatever comes of this.
      try { result.agentGuide = agentGuide(option === "--agent-guide" ? "on" : "refresh", target); }
      catch (error) { result.agentGuide = { ok: false, error: error.message }; }
      break;
    case "rollback":
      result = rollbackLatestGeneration(target);
      break;
    case "uninstall":
      result = uninstallWorkbench(target, overlay);
      if (result.ok) result.agentGuide = agentGuide("off", target).files;
      break;
    default:
      throw new Error(`Unknown mode: ${mode}`);
  }
  if (!result.ok) throw new Error(result.error);
  if (mode !== "dry-run") await stopScheduler(target);
  console.log(JSON.stringify(result));
  if (mode !== "dry-run") await stopDaemons(target);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
