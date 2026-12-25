// Gives a text to the agent in a terminal, or says why not. The same file is in agent-orchestrator, git-diff and git-panel (scripts/sync-shared.mjs).
import { appHome, exec, home, window as app } from "herdr";
import { mkdir, unlink, writeFile } from "fs/promises";
import { findNodeBin } from "./platform-runtime.js";
import { findToolBin } from "./tool-bin.js";

const LONG = 8000; // Windows takes 32,767 characters for a whole command line, and a quote may take two of them

/** `mod`: whose copy of agent-send.mjs runs. Without a text it only looks whether one could be sent. Returns { ok, stdout, kind, said }: `kind` and `said`, for a person, are explained there. */
export async function sendToAgent(mod, terminal, text, { states, ms }) {
  const at = { exec, home: home(), appHome: appHome(), platform: app()?.platform };
  const dir = `${appHome()}/data/${mod}`, file = text?.length > LONG ? `${dir}/send-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt` : "";
  try {
    if (file) {
      await mkdir(dir, { recursive: true });
      await writeFile(file, text);
    }
    const r = await exec((await findNodeBin(at)) || "node", [`${appHome()}/mods/${mod}/agent-send.mjs`, (await findToolBin("hc", at)) || "hc", String(ms), states, terminal, ...(file ? ["--file", file] : text == null ? [] : [text])], { timeout: ms + 15000 });
    if (r.code === 0) return { ok: true, stdout: r.stdout };
    let error = {};
    try { ({ error } = JSON.parse(r.stderr)); } catch {}
    return { ok: false, kind: error.kind ?? "", said: error.said || error.message || (r.stderr || r.stdout || `agent-send exit ${r.code}`).trim() };
  } catch (e) {
    const why = String(e?.message ?? e);
    // A computer that slept can bring it here too, and by then the text may have arrived.
    return /took longer|timed? ?out/i.test(why) ? { ok: false, kind: "timeout", said: `发送超时，不确定 Agent 有没有收到，请先看它（${why}）` } : { ok: false, kind: "not_started", said: `没有发出：发送程序启动不了（${why}）` };
  } finally {
    if (file) await unlink(file).catch(() => {});
  }
}
