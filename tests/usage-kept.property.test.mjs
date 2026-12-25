// collect.mjs keeps what it read of each transcript. Whatever happens to the files between two runs, its answer is the one
// that a run gives which keeps nothing and reads every file from the start.
//   FUZZ_CASES=200 node --test tests/usage-kept.property.test.mjs   more runs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { mulberry32 } from "./fuzz-rng.mjs";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods/agent-usage/collect.mjs");
const run = promisify(execFile);
const NOW = new Date(2026, 5, 15, 18).getTime();

async function collect(home, state) {
  const { stdout, stderr } = await run(process.execPath, [script, "--home", home, "--now", String(NOW), "--no-devcontainers", ...(state ? ["--state", state] : ["--no-state", "--no-rg"])], { maxBuffer: 1 << 26 });
  assert.equal(stderr, "");
  const { took, ...doc } = JSON.parse(stdout);
  return { ...doc, lines: took.lines, bad: took.bad };
}

// 21 once failed: the folder of a line that had no end yet was kept.
const SEEDS = process.env.FUZZ_CASES ? Array.from({ length: Number(process.env.FUZZ_CASES) }, (_, i) => i + 1) : [1, 21];
for (const seed of SEEDS) {
  test(`usage kept, seed ${seed}: the answer is that of a run that keeps nothing`, async () => {
    const rnd = mulberry32(seed), int = (n) => Math.floor(rnd() * n), pick = (a) => a[int(a.length)];
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "usage-kept-")), state = path.join(home, "state");
    try {
      const claude = path.join(home, ".claude/projects/-w-app"), codex = path.join(home, ".codex/sessions/2026");
      const files = [`${claude}/a.jsonl`, `${claude}/b é.jsonl`, `${claude}/a/subagents/agent-1.jsonl`, `${codex}/x.jsonl`, `${codex}/y.jsonl`];
      for (const f of files) fs.mkdirSync(path.dirname(f), { recursive: true });
      let at = NOW - 20 * 3600000, id = 0, total = 0;
      const claudeLine = () => {
        const timestamp = new Date(at += int(300000)).toISOString();
        const kind = int(10);
        if (kind === 0) return JSON.stringify({ type: "ai-title", aiTitle: `t${int(9)}` });
        if (kind === 1) return JSON.stringify({ type: "cost-state", totalCostUSD: rnd() * 9, modelUsage: { m: { costUSD: 1, inputTokens: 5, outputTokens: 6, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } });
        if (kind === 2) return `{"type":"assistant","usage":{ cut`;
        if (kind === 3) return JSON.stringify({ type: "user", cwd: "/w/other", message: { content: "x".repeat(int(9000)) } });
        const cw = int(500);
        return JSON.stringify({ type: "assistant", timestamp: kind === 4 ? "never" : timestamp, cwd: pick(["/w/app", "/w/app", "/w/two", undefined]), isSidechain: rnd() < 0.2,
          requestId: `r${id}`, message: { id: kind === 5 ? undefined : `m${rnd() < 0.5 ? id : ++id}`, model: pick(["claude-opus-5-6", "claude-opus-5-6", "claude-haiku-5-5", "<synthetic>"]),
            usage: { input_tokens: int(99), output_tokens: int(999), cache_read_input_tokens: int(9999), cache_creation_input_tokens: cw, cache_creation: rnd() < 0.5 ? { ephemeral_1h_input_tokens: int(cw + 1) } : undefined } } });
      };
      const codexLine = () => {
        const timestamp = new Date(at += int(300000)).toISOString();
        if (int(5) === 0) return JSON.stringify({ timestamp, type: "session_meta", payload: { id: `s${int(3)}`, cwd: "/w/app", source: pick(["cli", { subagent: "x" }]) } });
        if (int(5) === 0) return JSON.stringify({ timestamp, type: "turn_context", payload: { model: pick(["gpt-5", "gpt-5-codex"]) } });
        const n = int(999); total += rnd() < 0.8 ? n : 0;
        return JSON.stringify({ timestamp, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: n, cached_input_tokens: int(n + 1), output_tokens: int(99), total_tokens: n } },
          rate_limits: { primary: { used_percent: int(100), window_minutes: 10080, resets_at: Math.floor(NOW / 1000) + 90000 } } } });
      };
      const some = (f) => Array.from({ length: 1 + int(6) }, f.startsWith(codex) ? codexLine : claudeLine).join("\n") + (rnd() < 0.7 ? "\n" : "");
      const did = [];
      for (let step = 0; step < 14; step++) {
        for (let k = 1 + int(3); k > 0; k--) {
          const f = pick(files), there = fs.existsSync(f), what = there ? int(8) : 0;
          did.push(`${step}: ${path.basename(f)} ${what}`);
          if (what === 5) fs.rmSync(f);
          else if (what === 6) fs.truncateSync(f, int(fs.statSync(f).size + 1));
          else if (what === 7) fs.writeFileSync(f, some(f) + some(f)); // written anew, longer or shorter
          else if (what === 4) { const l = some(f), cut = int(l.length); fs.appendFileSync(f, l.slice(0, cut)); await collect(home, state); fs.appendFileSync(f, l.slice(cut)); } // seen half written
          else fs.appendFileSync(f, some(f));
        }
        const damage = int(12);
        if (damage === 0 && step) fs.writeFileSync(path.join(state, "transcripts.json"), pick(["", "{", '{"fmt":1}', '{"fmt":99,"files":{}}']));
        // The state keeps limits of transcripts that are gone, so those are compared with a run from the same state that has read no transcript.
        const same = path.join(home, "same");
        fs.rmSync(same, { recursive: true, force: true });
        if (step) fs.cpSync(state, same, { recursive: true });
        fs.rmSync(path.join(same, "transcripts.json"), { force: true });
        const [kept, anew, plain] = await Promise.all([collect(home, state), collect(home, same), collect(home)]);
        const why = `seed ${seed}\n${did.join("\n")}`;
        assert.deepEqual(kept, anew, why);
        assert.deepEqual({ ...kept, limits: 0 }, { ...plain, limits: 0 }, why);
      }
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
}
