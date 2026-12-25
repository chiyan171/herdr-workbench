// Watches pull requests, and wakes the agent the person chose when something happens on one: a check failed, somebody wrote,
// a conflict, merged or closed. The file of a watch says what its agent was told. What to tell is how the last look differs
// from that, so nothing is told twice, also over a restart, and what is over by the time the agent is free is not told at all.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolveLiveSessionId } from "./session-ref.js";

const here = (file) => fileURLToPath(new URL(file, import.meta.url));
const MIN = 60000, HOUR = 60 * MIN;
const MOST_BY_TALK = 10, MOST_FAILURES = 8;
const SPARE = 500; // requests of the hour that are left to the person
const KEEP_ENDED = 7 * 24 * HOUR;
const SETTLE = 25000; // after this long agent-send.mjs is through, whatever came of it

/** What the agent does not know yet, or null. `told`: what it was told. `seen`: a look (git-panel/pr-look.mjs). */
export function newsOf({ told, onPass }, seen) {
  const end = seen.item.state !== "open";
  const fresh = seen.talk.filter((c) => c.at >= told.since && !told.seen.includes(c.id));
  const news = {
    end,
    failing: end ? [] : seen.failing.filter((c) => !told.failing.includes(c.id)),
    conflict: !end && seen.conflict === true && !told.conflict,
    passed: !end && onPass && seen.passed && !told.passed, rest: seen.rest,
    talk: fresh.filter((c) => c.trusted), others: fresh.filter((c) => !c.trusted).length,
  };
  return end || news.failing.length || news.conflict || news.passed || news.talk.length ? news : null;
}

/** All there is to know after `seen`. Every id a look still shows is kept, however old. */
const knowing = (seen, { since = seen.newest, seen: ids = [], conflict = null } = {}) => ({
  since, seen: [...ids.filter((id) => !seen.talk.some((c) => c.id === id)).slice(-300), ...seen.talk.map((c) => c.id)],
  failing: seen.failing.map((c) => c.id), conflict: seen.conflict ?? conflict, passed: seen.passed,
});

const brief = (n, item) => [
  n.end && (item.state === "merged" ? "已合并" : "已关闭"), n.failing.length && `${n.failing.length} 个检查失败`,
  n.conflict && "出现冲突", n.passed && (n.rest.length ? `必需的检查都通过了，另有 ${n.rest.length} 个没有通过` : "检查都通过了"), n.talk.length && `${n.talk.length} 条新评论`,
].filter(Boolean).join("、");

const refuse = (message) => Object.assign(new Error(message), { statusCode: 400 });
const programOf = (term) => path.basename(term.foreground?.name || term.argv?.[0] || "").replace(/^-/, "").replace(/\.exe$/i, "");

/**
 * `run(bin, args, { timeoutMs, input })`: a command, as { code, stdout, stderr }. `write(file, value)`: safely to the disk.
 * `notice(title, body)`: for the person. `restarting(address)`: is the agent there being restarted?
 */
/** Gives a text to the agent in a terminal. It goes by a file: a command line has an end, on Windows after 32,767 characters. */
export async function sendText(run, dir, states, address, text) {
  const file = path.join(dir, `send-${randomUUID()}.txt`);
  try {
    try { fs.writeFileSync(file, text, { mode: 0o600 }); } catch (e) {
      return { code: 1, stdout: "", stderr: JSON.stringify({ error: { kind: "unavailable", message: e.message, said: `没有发出：写不了 ${file}（${e.code}）` } }) };
    }
    return await run(process.execPath, [here("agent-send.mjs"), "hc", "15000", states, address, "--file", file], { timeoutMs: SETTLE });
  } finally { fs.rmSync(file, { force: true }); }
}

export function createPrWatch({ dataRoot, run, write, notice, restarting }) {
  const dir = path.join(dataRoot, "watches"), appHome = path.resolve(dataRoot, "../..");
  const watches = new Map(), looks = new Map(), busy = new Map(), pausedUntil = new Map(), logins = new Map(), starting = new Map(), searched = new Map(), damaged = [];
  const stops = new Map(); // how often each was stopped while a round of it went on
  let closing = false, ticked = 0;

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(dir)) if (name.endsWith(".json")) {
    try {
      const w = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      if (`${w.id}.json` !== name || !w.agent || !w.told) throw new Error();
      watches.set(w.id, w);
    } catch { damaged.push(path.join(dir, name)); }
  }

  const put = (w) => { if (watches.get(w.id) === w) write(path.join(dir, `${w.id}.json`), w); };
  const label = (w) => `${w.provider === "gitlab" ? "MR !" : "PR #"}${w.number}（${w.repo}）`;
  /** Tells the person once, until the agent got it. */
  function warn(w, note, body) {
    if (w.warned !== note) notice(`${label(w)}：${note}`, body);
    w.warned = w.note = note;
  }
  function end(w, why, body = "") {
    Object.assign(w, { on: false, why, note: "", endedAt: Date.now() });
    if (body) notice(`${label(w)}：已停止盯它`, `${why}。${body}`);
  }

  async function forge(job, timeoutMs = 60000) {
    const r = await run(process.execPath, [here("../git-panel/pr-look.mjs"), appHome], { timeoutMs, input: JSON.stringify(job) });
    try { return JSON.parse(r.stdout); } catch { return { ok: false, kind: "error", message: r.stderr.trim().split("\n").at(-1).slice(0, 200) || "没有回应" }; }
  }

  // ---- the agent

  async function terminal(address) {
    const r = await run("hc", ["get", "--json", address], { timeoutMs: 15000 });
    try { return { term: JSON.parse(r.stdout) }; } catch { return { missing: r.stderr.includes('"not_found"') }; }
  }

  /** The conversation in a terminal. Claude leaves a note of it for each process; others say it in how they were started. */
  async function sessionOf(term) {
    try {
      if (term.address.includes("/")) throw new Error();
      const r = await run(process.execPath, [here("../session-manager/session-ops.mjs"), "-", "", "running"], { timeoutMs: 15000 });
      return JSON.parse(r.stdout).running.find((x) => x.pid === term.foreground.pid).id;
    } catch { return resolveLiveSessionId(term); }
  }

  const isIn = (term, agent) => term?.state === "live" && (agent.app && term.status ? term.status.app === agent.app : programOf(term) === agent.program);

  /** How the agent is: ready, busy, blocked, away (nobody can tell now) or gone. One that was restarted elsewhere is found by its conversation. */
  async function lookUp(w) {
    const { agent } = w, { term, missing } = await terminal(agent.terminal);
    if (!term && !missing) return { state: "away" };
    if (restarting(agent.terminal)) return { state: "busy" };
    if (isIn(term, agent)) {
      const state = term.status?.state;
      if (state || !agent.app) starting.delete(agent.terminal);
      else {
        // It starts. Where the core can't see which program runs, an agent that quit looks the same.
        if (!starting.has(agent.terminal)) starting.set(agent.terminal, Date.now());
        return { state: Date.now() - starting.get(agent.terminal) < 2 * MIN ? "busy" : "gone" };
      }
      return { state: state === "working" ? "busy" : state === "blocked" ? "blocked" : "ready", turn: term.turn };
    }
    if (Date.now() - (searched.get(w.id) ?? 0) < 2 * MIN) return { state: "gone" }; // it takes a program for each terminal
    searched.set(w.id, Date.now());
    const machine = agent.terminal.includes("/") ? agent.terminal.slice(0, agent.terminal.lastIndexOf("/") + 1) : "";
    let all = [];
    if (agent.session) try { all = JSON.parse((await run("hc", ["ls", "--json"], { timeoutMs: 15000 })).stdout).terminals; } catch {}
    for (const { address } of all) {
      if (address === agent.terminal || !address.startsWith(machine) || address.includes("/") !== Boolean(machine)) continue;
      const other = (await terminal(address)).term;
      if (!isIn(other, agent) || await sessionOf(other) !== agent.session) continue;
      agent.terminal = address;
      put(w);
      return { state: "busy" }; // for the next round to see how it is
    }
    return { state: "gone" };
  }

  // ---- one watch

  const every = (w) => {
    if (w.failures) return Math.min(2 ** w.failures, 30) * MIN;
    const still = Date.now() - w.changedAt;
    return (still > 6 * HOUR ? 15 : still > HOUR ? 5 : 2) * MIN;
  };
  const server = (w) => `${w.provider} ${w.repo.split("/").length > 2 ? w.repo.split("/")[0] : ""}`;

  /** The accounts whose comments are the person's or the agent's own. */
  async function ownLogins(w) {
    const at = w.agent.terminal.lastIndexOf("/"), machine = at < 0 ? null : w.agent.terminal.slice(0, at);
    const key = `${server(w)} ${machine ?? ""}`, known = logins.get(key);
    if (known && Date.now() - known.at < 6 * HOUR) return known.list;
    const list = (await forge({ op: "who", provider: w.provider, repo: w.repo, machine })).logins ?? [];
    if (list.length) logins.set(key, { list, at: Date.now() });
    return list.length ? list : known?.list ?? [];
  }

  async function look(w) {
    const last = looks.get(w.id);
    const seen = await forge({ op: "look", provider: w.provider, repo: w.repo, number: w.number, own: await ownLogins(w), seen: w.told?.seen ?? null, mark: last?.mark });
    if (closing) return;
    w.lookedAt = Date.now();
    if (!seen.ok) {
      w.error = seen.message;
      if (seen.kind === "rate-limited") pausedUntil.set(server(w), Date.now() + 15 * MIN);
      else if (++w.failures >= MOST_FAILURES) end(w, `连续 ${MOST_FAILURES} 次读不到它：${seen.message}`, "修好后可以在「定时任务」面板里继续。");
      return;
    }
    if (seen.quota?.remaining < SPARE) pausedUntil.set(server(w), seen.quota.resetAt);
    if (!seen.talk) Object.assign(seen, { talk: last.talk, newest: last.newest });
    if (!w.told) w.told = knowing(seen);
    // A look shows the last ones only. What newer ones pushed out before the agent knew of it is kept; what somebody deleted is not.
    const pushedOut = (c) => c.at >= w.told.since && !w.told.seen.includes(c.id) && !seen.talk.some((x) => x.id === c.id || x.kind.slice(0, 2) === c.kind.slice(0, 2) && x.at < c.at);
    seen.talk = [...last?.talk.filter(pushedOut) ?? [], ...seen.talk];
    // What is over may be told again when it comes back.
    w.told.failing = w.told.failing.filter((id) => seen.failing.some((c) => c.id === id));
    if (w.told.conflict === null || !seen.conflict) w.told.conflict = seen.conflict ?? w.told.conflict; // GitHub needs a moment to find out
    w.told.passed &&= seen.passed;
    const state = JSON.stringify([seen.item.updatedAt, seen.sha, seen.item.ciState, seen.failing, seen.conflict]);
    if (state !== w.state) Object.assign(w, { state, changedAt: Date.now() });
    Object.assign(w, { failures: 0, error: "", title: seen.item.title, url: seen.item.url });
    looks.set(w.id, seen);
  }

  /** The agent has it, or may have it: it is not sent again. */
  function sent(w) {
    const { told, at, what, end: over, byTalk } = w.sending;
    Object.assign(w, { told, sending: null, note: "", warned: "", woke: { at, what }, byTalk: byTalk ? w.byTalk + 1 : 0 });
    if (over) end(w, what);
    else if (w.byTalk >= MOST_BY_TALK) end(w, `已经连续 ${MOST_BY_TALK} 次只因为评论叫醒 Agent`, "要接着盯，可以在「定时任务」面板里继续。");
  }

  /** A send that nobody saw the end of: this program ended, or the agent. Its turn says if the text arrived. True when that is settled. */
  async function settle(w) {
    if (Date.now() - w.sending.at < SETTLE) return false;
    const { term, missing } = await terminal(w.sending.terminal);
    if (!term && !missing) return false;
    if (isIn(term, w.agent) && term.status && term.status.state !== "working" && term.turn === w.sending.turn) w.sending = null;
    else {
      const { what, terminal: address } = w.sending;
      sent(w);
      notice(`${label(w)}：不确定 Agent 有没有收到`, `发送途中断了，没有再发一次。请到终端 ${address} 看看它知不知道：${what}`);
    }
    put(w);
    return true;
  }

  async function wake(w, seen, news) {
    const { state, turn } = await lookUp(w), what = brief(news, seen.item);
    if (state === "gone" && news.end) return end(w, what, "它的 Agent 已退出，没能告诉它。");
    if (state === "gone") return warn(w, "Agent 已退出，新情况还没告诉它", `${what}。请到这个 PR 的页面重新选一个 Agent。`);
    if (state === "blocked") return warn(w, "Agent 在等你确认，新情况还没告诉它", `${what}。你处理完，它就会收到。`);
    if (state !== "ready") { w.note = state === "away" ? "暂时连不上 Agent 的终端" : `Agent 在忙，做完就告诉它：${what}`; return; }
    const { ok, text, message } = await forge({ op: "text", provider: w.provider, repo: w.repo, item: seen.item, news }, 150000);
    if (!ok) throw new Error(message);
    if (closing || !w.on || watches.get(w.id) !== w) return;
    const address = w.agent.terminal;
    // Written before the text leaves: whoever finds this later knows that it may have arrived.
    w.sending = { at: Date.now(), terminal: address, turn, told: knowing(seen, w.told), what, end: news.end, byTalk: !news.end && !news.failing.length && !news.conflict && !news.passed };
    try { put(w); } catch (e) { w.sending = null; throw e; }
    const r = await sendText(run, dataRoot, w.agent.app ? "idle,done,error" : "idle,done,error,none", address, text);
    if (r.code === 0) sent(w);
    // Certainly not sent: UNSENT in agent-send.mjs. Anything else is for settle().
    else if (/"kind":"(unread|status_mismatch|held_up|not_found|unavailable)"/.test(r.stderr)) w.sending = null;
    if (r.code !== 0) try { w.note = JSON.parse(r.stderr).error.said; } catch {}
    if (r.code === 0) w.agent.session = await terminal(address).then(({ term }) => term && sessionOf(term)) || w.agent.session;
  }

  async function step(w) {
    if (w.sending && !(await settle(w))) return;
    if (!w.on) return;
    const over = looks.get(w.id)?.item.state, open = !over || over === "open";
    if (open && Date.now() >= Math.max(w.lookedAt + every(w), pausedUntil.get(server(w)) ?? 0)) { await look(w); put(w); }
    const seen = looks.get(w.id), was = JSON.stringify(w);
    if (!seen || !w.on || closing) return;
    const news = newsOf(w, seen);
    if (news) await wake(w, seen, news);
    else w.note = w.warned = "";
    if (JSON.stringify(w) !== was) put(w);
  }

  /** One at a time for each: a round may take longer than the clock. */
  function turnOf(id, fn) {
    const next = (busy.get(id) ?? Promise.resolve()).catch(() => {}).then(fn);
    busy.set(id, next);
    next.catch(() => {}).then(() => { if (busy.get(id) === next) busy.delete(id); });
    return next;
  }

  function tick() {
    const now = Date.now();
    // The clock was ahead and has been set right. What was noted by it would hold everything up until then.
    if (now < ticked - MIN) for (const by of [pausedUntil, logins, starting, searched]) by.clear();
    ticked = now;
    for (const w of watches.values()) {
      for (const at of ["lookedAt", "changedAt", "endedAt"]) if (w[at] > now) w[at] = now;
      if (w.sending?.at > now) w.sending.at = now;
      if (busy.has(w.id)) continue;
      if (!w.on && !w.sending && Date.now() - w.endedAt > KEEP_ENDED) { stop(w.id); continue; }
      turnOf(w.id, () => step(w)).catch((e) => {
        w.error = String(e?.message ?? e);
        try { put(w); } catch {} // the list has it
      });
    }
  }

  async function save({ provider, repo, number, terminal: address, name, onPass }) {
    if (!["github", "gitlab"].includes(provider) || !/^[\w.:-]*\w[\w.:-]*(\/[\w.-]*\w[\w.-]*)+$/.test(repo) || !Number.isInteger(number) || number < 1) throw refuse("没有说清是哪个 PR");
    const id = encodeURIComponent(`${provider}:${repo.toLowerCase()}:${number}`);
    const before = stops.get(id);
    const wanted = () => { if (stops.get(id) !== before) throw refuse("没有盯它：你刚刚停止了"); };
    return turnOf(id, async () => {
      const old = watches.get(id);
      let agent = old?.agent;
      if (address) {
        const { term } = await terminal(String(address));
        if (term?.state !== "live") throw refuse("找不到这个 Agent 的终端，请重新选一个");
        agent = { terminal: term.address.includes("/") ? term.address : String(address), name: String(name || term.title || address), app: term.status?.app ?? null, program: programOf(term), session: await sessionOf(term) };
      }
      if (!agent) throw refuse("请选一个 Agent");
      wanted();
      if (old?.on) {
        if (onPass && !old.onPass) old.told.passed = looks.get(id)?.passed ?? old.told.passed;
        Object.assign(old, { agent, onPass: onPass ?? old.onPass });
        if (address) old.note = old.warned = "";
        put(old);
        return old;
      }
      const w = { id, provider, repo, number, title: "", agent, onPass: Boolean(onPass), on: true, why: "", told: null, sending: null, byTalk: 0, failures: 0, lookedAt: 0, changedAt: 0, error: "", note: "", warned: "", woke: null };
      looks.delete(id);
      await look(w);
      wanted();
      if (!w.told) throw refuse(`没有开始盯：${w.error}`);
      if (looks.get(id).item.state !== "open") throw refuse("没有开始盯：它已经合并或关闭了");
      watches.set(id, w);
      put(w);
      return w;
    });
  }

  function stop(id) {
    if (busy.has(id)) stops.set(id, (stops.get(id) ?? 0) + 1);
    watches.delete(id);
    looks.delete(id);
    fs.rmSync(path.join(dir, `${path.basename(String(id))}.json`), { force: true });
  }

  /** Goes on after it stopped by itself. What happened meanwhile is told. */
  function resume(id) {
    const w = watches.get(id);
    if (!w) throw Object.assign(new Error("没有在盯它了"), { statusCode: 404 });
    Object.assign(w, { on: true, why: "", byTalk: 0, failures: 0, error: "", lookedAt: 0 });
    put(w);
    tick();
    return w;
  }

  return {
    save, stop, resume, tick,
    /** Files that can't be read, until the watch is made anew or the file is removed. */
    damaged: () => damaged.filter((file) => fs.existsSync(file) && !watches.has(path.basename(file, ".json"))),
    list: () => [...watches.values()].map(({ told, state, ...w }) => ({ ...w, pausedUntil: pausedUntil.get(server(w)) > Date.now() ? pausedUntil.get(server(w)) : null })),
    idle: () => Promise.allSettled(busy.values()),
    /** Lets a send that is under way end, so that its outcome is known. */
    async close() {
      closing = true;
      if ([...watches.values()].some((w) => w.sending)) await Promise.race([this.idle(), new Promise((r) => setTimeout(r, 3000))]);
    },
  };
}
