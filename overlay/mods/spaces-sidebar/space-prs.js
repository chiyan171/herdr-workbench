// The pull request (GitLab: merge request) of a space's branch, on its row. git-panel/space-prs.mjs asks for all of them at once,
// with the accounts of the Git panel. Whatever goes wrong there, the row just has no number: nothing is said, and what was
// known before is not drawn as if it were still so.
import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { appHome, exec, home, shared, window } from "herdr";
import { findNodeBin } from "./platform-runtime.js";

const MIN = 60000;
const FAST = 2 * MIN;  // between two rounds while something changes; each quiet round doubles it
const SLOWEST = 3;     // doublings: 16 minutes
const WATCHED = 1;     // while checks run, or a server did not answer: 4 minutes
const GAP = 10000;     // before a branch that was never asked about is asked about alone
const CI = { pass: ["✓", "检查通过", "ansi2"], fail: ["✕", "检查没有通过", "ansi1"], part: ["!", "必需的检查通过，有的任务失败", "blocked"], pending: ["●", "检查还在跑", "working"] };
const ENDED = { merged: ["已合并", "ansi5"], closed: ["已关闭", "dim"] };
const machineOf = (g) => { try { return JSON.parse(g.repo)[0]; } catch { return null; } };
const keyOf = (g) => `${g.repo}\0${g.branch}`;

export class SpacePrs {
  constructor() {
    this.prs = new Map(); // repo and branch -> its pull request, or null
    this.until = 0;       // what is in `prs` counts until then
    this.last = 0;        // when it asked last
    this.next = 0;        // when the next round is
    this.step = 0;        // doublings now
    this.wait = {};       // whom not to ask before when (space-prs.mjs)
    this.asking = false;
  }

  /** Called often. `git`: what the sidebar knows of its spaces' places, null for one without a repository. `folded`: machines whose spaces can't be seen. */
  look(cx, git, folded) {
    if (!window()?.visible) this.away = true;
    if (!window()?.visible || this.asking) return;
    const places = git.filter((g) => g && !folded.has(machineOf(g)));
    const accounts = shared("git-panel.accounts"), moved = JSON.stringify(places.map((g) => [g.repo, g.branch, g.ahead, g.behind]).sort());
    if (this.away || moved !== this.moved || accounts !== this.accounts) {
      if (accounts !== this.accounts) { this.wait = {}; this.next = 0; }
      Object.assign(this, { away: false, moved, accounts, step: 0, next: Math.min(this.next, this.last + FAST) });
    }
    const now = Date.now(), all = now >= this.next;
    const todo = places.filter((g) => g.branch !== "(detached)" && (all || !this.prs.has(keyOf(g))));
    if (!todo.length || now - this.last < GAP) return;
    this.asking = true;
    this.last = now;
    cx.spawn(async (cx) => {
      const said = await this.ask(todo).catch(() => null), before = JSON.stringify([...this.prs]);
      if (all) this.prs.clear();
      for (const g of todo) this.prs.set(keyOf(g), said?.places?.[g.repo]?.[g.branch] ?? null);
      this.wait = said?.wait ?? this.wait;
      const changed = JSON.stringify([...this.prs]) !== before, failed = !said || said.failed;
      if (all) {
        const most = failed || [...this.prs.values()].some((pr) => pr?.ci === "pending") ? WATCHED : SLOWEST;
        this.step = changed && !failed ? 0 : Math.min(this.step + 1, most);
        this.next = Date.now() + FAST * 2 ** this.step;
        this.until = this.next + 2 * MIN;
      }
      this.asking = false;
      if (changed) cx.notify();
    });
  }

  async ask(todo) {
    const places = new Map();
    for (const { repo, top, branch } of todo) {
      if (!places.has(repo)) places.set(repo, { id: repo, on: machineOf({ repo }), cwd: top, branches: new Set() });
      places.get(repo).branches.add(branch);
    }
    const job = { places: [...places.values()].map((p) => ({ ...p, branches: [...p.branches] })), wait: this.wait };
    const node = (await findNodeBin({ exec, home: home(), appHome: appHome(), platform: window()?.platform })) || "node";
    const r = await exec(node, [`${appHome()}/mods/git-panel/space-prs.mjs`, appHome(), JSON.stringify(job)], { cwd: home(), timeout: 90000 });
    try { return JSON.parse(r.stdout); } catch { return null; }
  }

  /** What stands at the end of a row: [] without a pull request, so that the row is as it was. `g`: the git of its space, or null. */
  badge(g, t, id) {
    const pr = g && Date.now() < this.until && this.prs.get(keyOf(g));
    if (!pr) return [];
    const [mark, says, color] = CI[pr.ci] ?? [], [ended, endedColor] = ENDED[pr.state] ?? [];
    const words = ended ? [ended] : [pr.draft && "草稿", says].filter(Boolean);
    return [h_flex()
      .id(`pr-${id}`)
      .flex_shrink(1) // last of all: the buttons after it must stay on the row
      .min_w(0)
      .overflow_hidden()
      .whitespace_nowrap()
      .gap(3)
      .px(3)
      .mx(-3)
      .items_center()
      .rounded(4)
      .text_size(11)
      .text_color(t.muted)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(`${pr.ref[0] === "!" ? "MR" : "PR"} ${pr.ref}${words.length ? `：${words.join("，")}` : ""}。点击在浏览器打开`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (/^https?:\/\//.test(pr.url)) cx.open_url(pr.url);
        this.away = true; // it may be merged there: the next round is soon
      })
      .child(pr.ref)
      .when(Boolean(ended), (el) => el.child(div().text_color(t[endedColor]).child(ended)))
      .when(!ended && pr.draft, (el) => el.child(div().text_color(t.dim).child("草稿")))
      .when(!ended && Boolean(mark), (el) => el.child(div().text_color(t[color]).child(mark)))];
  }
}
