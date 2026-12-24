// Prints 1 when the program in a terminal takes a paste as one text, and 0 when each line of it would run.
// herdr-core draws the terminal for every new viewer, with the modes its program has set. Mode 2004 is
// bracketed paste, and Herdr goes by the same mode when it pastes.
// usage: node paste-mode.mjs <path of hc> <terminal>
import { spawn } from "node:child_process";

const [hc, terminal] = process.argv.slice(2);
const env = { ...process.env };
for (const k of ["HC_TERMINAL_ID", "HC_SCOPE", "HC_TERMINAL_SOCKET"]) delete env[k];
const viewer = spawn(hc, ["attach", "--observe", terminal], { env, stdio: ["pipe", "pipe", "ignore"] });
let drawn = "";
const answer = () => {
  viewer.kill();
  process.stdout.write(drawn.lastIndexOf("\x1b[?2004h") > drawn.lastIndexOf("\x1b[?2004l") ? "1" : "0", () => process.exit());
};
viewer.stdout.on("data", (d) => {
  if (!drawn) setTimeout(answer, 60); // the modes come first, the rest of the screen after them
  drawn += d;
});
viewer.on("error", answer);
viewer.on("exit", answer);
setTimeout(answer, 5000);
