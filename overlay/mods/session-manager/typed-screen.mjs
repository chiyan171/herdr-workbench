// Prints a terminal's screen without the grey text an agent draws in an empty input box itself (a suggestion, a hint):
// `hc read` gives the letters only, and a suggestion reads like something a person typed.
// node typed-screen.mjs <hc> <terminal>
import { spawn } from "node:child_process";

const [hc, terminal] = process.argv.slice(2);

// Faint, or a middle grey. Typed text is in the terminal's own colour, near white or near black.
function isGrey(sgr) {
  let grey = false;
  const plain = sgr.replace(/38[;:]2[;:]+(\d+)[;:](\d+)[;:](\d+)|38[;:]5[;:](\d+)|48[;:]2[;:]+\d+[;:]\d+[;:]\d+|48[;:]5[;:]\d+/g, (_all, r, g, b, n) => {
    const rgb = r ? [r, g, b].map(Number) : n >= 232 ? [8 + (n - 232) * 10] : n === "8" ? [128] : [0];
    grey ||= Math.min(...rgb) >= 80 && Math.max(...rgb) <= 190 && Math.max(...rgb) - Math.min(...rgb) < 40;
    return "";
  });
  return grey || plain.split(";").some((n) => n === "2" || n === "90");
}

function typed(screen) {
  // The core starts each run of one style with a reset.
  const runs = screen.split("\x1b[0m").map((run) => {
    const sgr = [...run.matchAll(/\x1b\[([\d;:]*)m/g)].map((m) => m[1]).join(";");
    return { run, grey: isGrey(sgr), cursor: sgr === "7" };
  });
  // The first letter of a suggestion is under the cursor the agent draws. The sign before the box stays, grey or not.
  return runs.map(({ run, grey, cursor }, i) => (grey || (cursor && runs[i + 1]?.grey) ? run.replace(/\x1b\[[\d;:]*m|[^\n›❯>\x1b]/g, "") : run)).join("");
}

const env = { ...process.env };
for (const key of ["HC_TERMINAL_ID", "HC_SCOPE", "HC_TERMINAL_SOCKET"]) delete env[key];
const child = spawn(hc, ["attach", "--observe", terminal], { env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
const chunks = [];
const end = () => child.kill();
const isRemote = terminal.includes("/");
const latest = setTimeout(end, isRemote ? 10000 : 4000);
let quiet, sawCursor = false;
child.on("error", () => process.exit(1));
child.stdout.on("data", (chunk) => {
  chunks.push(chunk);
  if (!sawCursor && /\x1b\[\d+;\d+H/.test(Buffer.concat(chunks).toString("utf8"))) sawCursor = true;
  clearTimeout(quiet);
  quiet = setTimeout(end, isRemote ? (sawCursor ? 150 : 800) : 100);
});
child.on("close", () => {
  clearTimeout(latest);
  // Changes to the first paint follow in ?2026h, and a full-screen program's screen follows the one below it.
  const screen = Buffer.concat(chunks).toString("utf8").split("\x1b[?2026h")[0].split("\x1b[?1049h").pop();
  // It ends with the place of the cursor. Without that the bottom of the screen may be missing.
  if (!/\x1b\[\d+;\d+H/.test(screen)) process.exit(1);
  process.stdout.write(typed(screen));
});
