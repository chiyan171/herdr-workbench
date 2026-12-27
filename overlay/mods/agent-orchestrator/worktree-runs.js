// New worktrees, each from `git worktree add` to the agent that works in it: the worktree, its space, the repository's
// setup command in a terminal there, the agent. The controller takes them through, so a dialog that closes stops nothing.
// worktrees.json holds the step each is at, and `doing` while something is under way that must not be done twice: after a
// restart a run goes on from there, or says that it does not know.

import { exec, machines, notify, setShared, spaces, terminals, window as app } from "herdr";
import { buildLaunchArgv, resolveTargetPlatform } from "./profiles-core.js";
import { isWinPlatform } from "./platform-runtime.js";
import { FINISH_ARGS, buildSetupArgv, remoteIsRepo } from "./worktree-core.js";
import { formatGitError } from "./git-remote-err.js";

const MOD = "agent-orchestrator";
export const SH_WORKTREES = `${MOD}.worktrees`; // what worktrees.json holds, for the dialogs
export const STEPS = { new: "等待创建", make: "正在创建 Worktree", setup: "正在运行初始化命令", agent: "正在启动 Agent", task: "正在把任务交给 Agent", done: "" };
const KEEP = 40;
const LONG = 600000;

/** The setup command belongs to a repository on a machine. It is typed by the person here and never read from the repository. */
export const setupKey = (main, on) => JSON.stringify([on ?? null, main]);

/** False for a file that parseWorktrees() would load only a part of, or nothing. */
export const isWholeWorktreeStore = (data) => Boolean(data?.setups) && typeof data.setups === "object" && Array.isArray(data.runs)
  && data.runs.every((r) => typeof r?.id === "string" && typeof r.path === "string" && Object.hasOwn(STEPS, r.step));

export function parseWorktrees(text) {
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return isWholeWorktreeStore(data) ? { v: 1, setups: data.setups, runs: data.runs } : { v: 1, setups: {}, runs: [] };
}

const said = (r, what) => (r.stderr || r.stdout || "").trim() || what;

/** Runs a command of Herdr and returns what it made: { space, tab, terminal }. run() would not say. */
export async function herdr(command, args) {
  const r = await exec("herdr-app", ["do", command, JSON.stringify(args)], { timeout: 60000 });
  let made = null;
  try { made = JSON.parse(r.stdout); } catch {}
  if (r.code !== 0 || !made?.space) throw new Error(made?.error?.message ?? made?.error ?? said(r, `${command} 没有成功`));
  return made;
}

export class WorktreeRuns {
  /** `host`: the controller, which has the files, the profiles and the queue. */
  constructor(host) {
    this.host = host;
    this.store = parseWorktrees(null);
    this.making = Promise.resolve();
  }

  publish() { setShared(SH_WORKTREES, { ...this.store, at: Date.now() }); }

  save() {
    this.publish();
    return this.host.saveStore("worktrees", () => this.store);
  }

  /** After a start of the app: what was only waiting goes on. */
  resume(cx) {
    for (const run of this.store.runs) {
      if (run.error || run.step === "done") continue;
      if (run.doing) this.failed(run, new Error("Herdr 在这一步关闭了，不知道做完没有。请先打开看一眼，再决定要不要重来"));
      else this.go(run, cx);
    }
    this.save();
  }

  op({ act, ...op }, cx) {
    const run = this.store.runs.find((r) => r.id === op.id);
    if (act === "new" && !this.store.runs.some((r) => op.runs.some((x) => x.id === r.id))) {
      this.store.runs.push(...op.runs);
      for (const old of this.store.runs.filter((r) => r.step === "done").slice(0, Math.max(0, this.store.runs.length - KEEP))) this.store.runs.splice(this.store.runs.indexOf(old), 1);
      for (const r of op.runs) this.go(r, cx);
    } else if (act === "command") {
      if (op.text) this.store.setups[op.key] = op.text;
      else delete this.store.setups[op.key];
    } else if (act === "forget") {
      this.store.runs = this.store.runs.filter((r) => r !== run && !(op.path && r.path === op.path && r.on === op.on));
    } else if (act === "skip" && run?.step === "setup") {
      run.skip = true;
      if (run.error) this.again(run, cx);
    } else if (act === "again" && run?.error) {
      this.again(run, cx);
    }
    this.save();
  }

  /** From the step it failed at. The error goes first, so a second click finds nothing to do. */
  again(run, cx) {
    Object.assign(run, { error: "", doing: false, terminal: run.step === "setup" ? "" : run.terminal, retry: true });
    this.go(run, cx);
  }

  failed(run, e) {
    run.error = String(e?.message ?? e);
    const what = { setup: "初始化没有完成，Agent 没有启动", agent: "Agent 没有启动", task: "任务没有交给 Agent" }[run.step] ?? (run.group && "Worktree 没有建好");
    // A single one that was not made has nothing to go on with. The dialog it came from says why, and still has what was typed.
    notify({ title: `${what ?? "Worktree 没有建好"} · ${run.name || run.branch}`, body: `${run.branch}：${run.error}${what ? "。点这里处理" : ""}`, level: "warning", timeout: what ? 60000 : 8000, ...(what && { action: { name: `${MOD}.worktree-runs` } }) });
  }

  go(run, cx) {
    cx.spawn(async (cx) => {
      try {
        if (run.step === "new" || run.step === "make") {
          // One at a time: git locks the repository, and a checkout has the disk busy.
          const mine = this.making.then(() => this.once(run, "make", "setup", () => this.make(run)));
          this.making = mine.catch(() => {});
          await mine;
        }
        if (run.step === "setup") await this.setup(run, cx);
        if (run.step !== "task") await this.once(run, "agent", run.task ? "task" : "done", () => this.agent(run));
        if (run.step === "task") await this.once(run, "task", "done", () => this.host.queueTask(run, cx));
        if (!run.group) notify({ title: "已创建隔离 Worktree Space", body: `${run.branch} · ${run.path}`, level: "success", timeout: 2800 });
      } catch (e) {
        run.doing = false;
        if (run.group && run.step === "make") run.error = String(e?.message ?? e); // the dialog and groupThrough say it once for all of them
        else if (this.store.runs.includes(run)) this.failed(run, e);
      } finally {
        this.groupThrough(run);
        await this.save();
        cx.notify();
      }
    });
  }

  group(run) { return run.group ? this.store.runs.filter((r) => r.group === run.group) : [run]; }

  /** One message when the last of the agents that got the same task is under way, or has failed. */
  groupThrough(run) {
    const all = this.group(run), ok = all.filter((r) => !r.error), names = (runs) => runs.map((r) => r.name).join("、");
    if (!run.group || !all.length || ok.some((r) => r.step !== "done")) return;
    const lost = all.filter((r) => r.error);
    if (!ok.length) return notify({ title: "没有一个 Agent 拿到任务", body: [...new Set(lost.map((r) => r.error))].join("；"), level: "warning", timeout: 8000 });
    notify({ title: lost.length ? `${all.length} 个 Agent 里有 ${lost.length} 个没拿到任务` : `${all.length} 个 Agent 都拿到了任务`, body: lost.length ? `没成：${names(lost)}。在 Worktree 列表里重试` : "在 Worktree 列表里对比结果", level: lost.length ? "warning" : "success", timeout: 8000, action: { name: `${MOD}.worktree-runs` } });
  }

  /** Saves, or ends the step: after a restart it would begin a second time. A file that can't be read is left alone, so nothing goes on from it. */
  async keep() {
    const saved = await this.save();
    if (!saved.ok && !this.host.unread.has("worktrees")) throw new Error(`进度存不下来，这一步没有开始：${saved.error}`);
  }

  /** The file knows before it begins, and when it is through and `next` is to come. */
  async once(run, step, next, work) {
    Object.assign(run, { step, doing: true });
    await this.keep();
    await work();
    Object.assign(run, { step: next, doing: false });
    await this.save();
  }

  async make(run) {
    const git = (args) => exec("git", ["--no-optional-locks", ...args], { cwd: run.cwd, on: run.on, timeout: LONG });
    // A second try finds what the first one made.
    if (run.retry && (await git(["-C", run.path, "symbolic-ref", "--short", "HEAD"])).stdout.trim() === run.branch) {
      const end = await git(["-C", run.path, ...FINISH_ARGS]), names = end.stdout.trim().split("\n").filter(Boolean);
      if (end.code !== 0) throw new Error(`文件没有写全：${said(end, run.path)}`);
      if (names.length) throw new Error(`其余文件已补齐。${names.slice(0, 5).join("、")}${names.length > 5 ? ` 等 ${names.length} 个文件` : ""} 和提交里的不一样，可能只写了一半。请看一眼，再重试`);
      return;
    }
    if (run.pr && !run.from) {
      const { remote, repo, refspec } = run.pr;
      if (repo && !remoteIsRepo((await git(["remote", "get-url", "--", remote])).stdout, repo)) throw new Error(`远端 ${remote} 已经不是 ${repo}，请刷新 Git 面板后再打开`);
      const got = await git(["fetch", "--", remote, refspec]);
      if (got.code !== 0) throw new Error(formatGitError(got, "git fetch PR/MR failed"));
    }
    const commit = async (ref) => { const r = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]); return r.code === 0 ? r.stdout.trim() : ""; };
    if (run.group && !run.from) {
      const from = await commit(`refs/heads/${run.base}`) || await commit("HEAD");
      if (!from) throw new Error("这个仓库还没有提交");
      for (const r of this.group(run)) r.from = from; // also when somebody commits, or Herdr restarts, before the next one is made
      await this.keep();
    }
    const there = await commit(`refs/heads/${run.branch}`);
    if (run.group && there && there !== run.from) throw new Error(`分支 ${run.branch} 已经有别的提交，请换一个分支名`);
    const add = await git(["-c", "checkout.workers=0", "worktree", "add", ...(there ? [run.path, run.branch] : ["-b", run.branch, run.path, ...(run.from ? [run.from] : [])])]);
    if (add.code !== 0) throw new Error(said(add, "git worktree add failed").replace(/^[^]*?(?=^fatal: )/m, "")); // git says first what it was about to do, and a toast shows one line
  }

  /** The space of a run, made when it is not there. `argv` is for its first terminal, whose address comes back when it is new. */
  async space(run, argv) {
    if ((spaces() ?? []).some((s) => s.id === run.space)) return "";
    const made = await herdr("space.new", { folder: run.path, machine: run.on ?? "", name: run.branch, ...(argv && { argv }), ...(run.quiet && { focus: false }) });
    run.space = made.space;
    return made.terminal;
  }

  /** Runs the repository's setup command in the space's own terminal and waits until it is through. */
  async setup(run, cx) {
    const command = run.skip ? "" : this.store.setups[setupKey(run.main, run.on)];
    if (!command) return;
    const git = (args) => exec("git", ["--no-optional-locks", ...args], { cwd: run.path, on: run.on, timeout: 20000 });
    if (!run.terminal) {
      await this.once(run, "setup", "setup", async () => {
        // The result is a line in a file next to the worktree's index. git reads and writes it on every machine.
        const file = await git(["rev-parse", "--git-path", "herdr-setup"]);
        if (file.code !== 0) throw new Error(said(file, "git rev-parse failed"));
        run.result = [file.stdout.trim(), `setup.r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`];
        const argv = buildSetupArgv({ platform: this.platform(run), result: run.result, main: run.main, command });
        run.terminal = await this.space(run, argv) || (await herdr("tab.new", { space: run.space, folder: run.path, name: "初始化", argv })).terminal;
      });
    }
    for (let gone = 0, quiet = 0; ;) {
      await cx.sleep(1000);
      if (run.skip) return;
      if (!this.store.runs.includes(run)) throw new Error("已移除");
      const r = await git(["config", "--file", run.result[0], "--get", run.result[1]]).catch(() => null);
      if (!r) continue; // the machine is away
      const state = r.stdout.trim();
      if (state === "0") return;
      if (/^\d+$/.test(state)) throw new Error(`初始化命令失败，退出码 ${state}`);
      const term = (terminals() ?? []).find((t) => t.address === run.terminal && t.state !== "exited");
      gone = term || (machines() ?? []).some((m) => m.name === (run.on ?? null) && m.layout !== "ready") ? 0 : gone + 1;
      if (gone > 4) throw new Error("初始化命令的终端被关闭了");
      // The shell under the command has the terminal again, and the command left no result: it was killed, or the computer restarted.
      quiet = state === "running" && !isWinPlatform(this.platform(run)) && term?.pid && term.foreground?.pid === term.pid ? quiet + 1 : 0;
      if (quiet > 4) throw new Error("初始化命令中途停了");
    }
  }

  async agent(run) {
    const inSight = !run.terminal || (spaces() ?? []).some((s) => s.active && s.id === run.space);
    await this.space(run);
    if (!run.profile) return;
    const profile = this.host.profilesStore.profiles.find((p) => p.id === run.profile);
    if (!profile) throw new Error(`启动配置「${run.name}」已经删除`);
    // After a long setup the person may be at work somewhere else.
    run.agent = (await herdr("tab.new", { space: run.space, folder: run.path, name: profile.name, argv: buildLaunchArgv(profile, { platform: this.platform(run) }), focus: inSight && !run.quiet })).terminal;
  }

  platform(run) { return resolveTargetPlatform({ on: run.on, folder: run.path, appPlatform: app()?.platform }); }
}
