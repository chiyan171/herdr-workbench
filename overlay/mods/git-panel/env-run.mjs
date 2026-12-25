#!/usr/bin/env node
// Runs gh or glab as an account of the Git panel. Arguments are in every list of processes, so its variables come in a file.
// usage: node env-run.mjs <file> <program> [arguments]
//   the file, which is deleted: { env: ["NAME=value", …], provider, server: whom it will ask, ms, on: SSH machine or null, cwd: its folder, hc: path of hc }
import { spawn } from "node:child_process";
import fs from "node:fs";
import { surroundings } from "./account-env.mjs";

const [file, program, ...args] = process.argv.slice(2);
let job;
try { job = JSON.parse(fs.readFileSync(file, "utf8")); } catch { console.error("the account cannot be read"); process.exit(1); }
fs.rmSync(file, { force: true });
const { env, provider, server, ms, on, cwd, hc } = job;

const how = { timeout: ms, windowsHide: true };
const THERE = 'while IFS= read -r v && [ -n "$v" ]; do export "$v"; done; exec "$@"';
const child = on
  ? spawn(hc, ["exec", "--stdin", "--on", on, ...(cwd ? ["--cwd", cwd] : []), "--timeout", String(Math.ceil(ms / 1000)), "--", "sh", "-c", THERE, "sh", program, ...args], { ...how, stdio: ["pipe", "inherit", "inherit"] })
  : spawn(program, args, { ...how, stdio: ["ignore", "inherit", "inherit"], env: { ...surroundings(provider, server), ...Object.fromEntries(env.map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)])) } });
child.stdin?.on("error", () => { /* it ended without reading: its exit code says why */ }).end(`${env.join("\n")}\n\n`);
child.on("error", (e) => { console.error(`${program}: ${e.code === "ENOENT" ? "command not found" : e.message}`); process.exitCode = 127; });
child.on("exit", (code) => { if (code === null) console.error(`${program}: timed out`); process.exitCode = code ?? 1; });
