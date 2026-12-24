// Asks git-diff/turns.mjs, which keeps what the agents changed turn by turn, on the machine that has the folder.
// The same file is in git-diff and agent-orchestrator (scripts/sync-shared.mjs).
import { readFile } from "fs/promises";
import { findNodeBin } from "./platform-runtime.js";

export const TURNS = "git-diff.turns"; // what the watching left: { open, roots, trouble } (agent-orchestrator/turn-watch.js)
export const TURNS_OFF = "git-diff.turns-off";
const NO_NODE = "没有找到 Node.js，每轮改动没有记录。装好 Node.js 后，下一轮起会记录";
const THERE = 'for p in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node" "$HOME/.fnm/aliases/default/bin/node" $(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1); do [ -x "$p" ] && exec "$p" --input-type=module -e "$1" -- "$2" "$3"; done; exit 127';

// `on`: the machine, null for this one. Nothing is installed on another machine: it gets the script with the question, without
// its comments, as a command line on Windows holds 32,000 characters.
export async function askTurns(command, data, on, { exec, home, appHome, platform }) {
  const file = `${appHome}/mods/git-diff/turns.mjs`, given = JSON.stringify(data), timeout = command === "start" || command === "end" ? 20000 : 70000;
  let r;
  if (on) r = await exec("sh", ["-c", THERE, "turns", (await readFile(file, "utf8")).replace(/^\s*\/\/.*\n/gm, ""), command, given], { on, timeout });
  else {
    const node = await findNodeBin({ exec, home, appHome, platform });
    if (!node) throw new Error(NO_NODE);
    r = await exec(node, [file, command, given], { timeout });
  }
  if (r.code === 127) throw new Error(NO_NODE);
  let answer;
  try { answer = JSON.parse(r.stdout); } catch { throw new Error(r.stderr.trim().split("\n").at(-1) || "每轮改动的记录没有回应"); }
  if (answer.error) throw Object.assign(new Error(answer.error), { slow: Boolean(answer.slow) });
  return answer;
}
