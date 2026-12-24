// The switch of a pull request that has the scheduler watch it and wake an agent (scheduler/pr-watch.mjs). It works on
// with the window closed, so what is shown here is read from the file the scheduler keeps of each watch.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, exec, home, notify, spaces, window as app } from "herdr";
import { readFile } from "fs/promises";
import { findNodeBin } from "./platform-runtime.js";
import { agentsFor } from "./pr-agent.js";

const WHAT = "检查失败、有新评论、出现冲突、合并或关闭时，自动告诉你选的 Agent。关掉窗口也有效。\n公开仓库里，只有有写权限的人的评论会叫醒它，其他人的只告诉它有几条。";
const dir = () => `${appHome()}/data/scheduler/watches`;
const idOf = (provider, repo, number) => encodeURIComponent(`${provider}:${repo.toLowerCase()}:${number}`); // as the scheduler names it
const clock = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };

// Two agents often have one title, so the tab says which.
const place = (agent) => [agent.spaceName, (spaces() ?? []).flatMap((s) => s.tabs).find((t) => t.id === agent.tab)?.name].filter(Boolean).join(" · ");

// By panel: { id, watch, busy, found: the agents to choose from, timer, still: its rounds since the last drawing }
const states = new WeakMap();

async function read(id) {
  try { return JSON.parse(await readFile(`${dir()}/${id}.json`, "utf8")); } catch { return null; }
}

async function refresh(me, cx) {
  const { id } = me, watch = await read(id);
  if (me.id === id && JSON.stringify(watch) !== JSON.stringify(me.watch)) { me.watch = watch; cx.notify(); }
}

// Each look of the scheduler draws the page again. When there was none for 40 minutes, the page is closed or the watch is over.
function follow(me, cx) {
  me.timer = cx.timer.every(4000, (cx) => {
    if (app()?.visible === false) return;
    if (++me.still > 600) { me.timer.cancel(); me.timer = null; }
    else cx.spawn((cx) => refresh(me, cx));
  });
}

async function scheduler(...args) {
  const at = { exec, home: home(), appHome: appHome(), platform: app()?.platform };
  const r = await exec((await findNodeBin(at)) || "node", [`${appHome()}/mods/scheduler/sched-cli.mjs`, ...args], { timeout: 90000 });
  if (r.code !== 0) throw new Error(/Error: (.+)/.exec(r.stderr)?.[1] ?? (r.stderr.trim().split("\n").at(-1) || "定时后台没有回应"));
}

export function prWatch(panel, ctx, it, repo, t, cx) {
  if (!repo) return div();
  const id = idOf(it.provider, repo, it.number), kind = it.provider === "gitlab" ? "MR" : "PR";
  let me = states.get(panel);
  if (!me) states.set(panel, me = {});
  if (me.id !== id) { Object.assign(me, { id, watch: null, found: null }); cx.spawn((cx) => refresh(me, cx)); }
  me.still = 0;
  if (!me.timer) follow(me, cx);
  const { watch } = me;
  if (it.state !== "open" && !watch) return div();

  const act = (fn) => (_e, cx) => {
    cx.stop_propagation();
    if (me.busy) return;
    me.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try { await fn(); } catch (e) { notify({ title: "没有改成", body: String(e?.message ?? e), level: "error" }); }
      const now = await read(id);
      if (me.id === id) me.watch = now;
      me.busy = false;
      cx.notify();
    });
  };
  const give = (agent) => async () => {
    me.found = null;
    await scheduler("watch", JSON.stringify({ provider: it.provider, repo, number: it.number, terminal: agent.address, name: `${agent.title} · ${place(agent)}` }));
  };
  const choose = async () => {
    const found = await agentsFor(it.provider, repo, { cwd: ctx.root, on: ctx.on });
    if (!found.length) throw new Error("请先在此仓库里打开一个 Agent");
    if (found.length === 1 && found[0].address !== watch?.agent.terminal) await give(found[0])();
    else if (me.id === id) me.found = found;
  };
  const link = (key, label, fn) => div().id(`fg-w-${key}`).flex_none().px(5).rounded(4).cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(act(fn)).child(label);
  const on = Boolean(watch?.on), said = watch && (watch.error || watch.note || (!on && watch.why));
  const wrong = watch && (watch.error || watch.warned || (!on && it.state === "open"));

  return v_flex().gap(4).text_size(11)
    .child(h_flex().gap(6).items_center().flex_wrap()
      .child(h_flex().id("fg-w-switch").h(23).px(8).gap(5).flex_none().items_center().rounded(5).bg(t.raised).cursor_pointer().text_color(on ? t.ansi2 : t.foreground).when(Boolean(me.busy), (e) => e.opacity(0.5)).hover((s) => s.bg(t.hover))
        .tooltip(WHAT).on_click(act(on ? () => scheduler("unwatch", id) : choose))
        .child(div().w(6).h(6).rounded(3).bg(on ? t.ansi2 : t.dim))
        .child(me.busy ? "请稍候…" : on ? `盯着这个 ${kind}: 开` : `盯着这个 ${kind}: 关`))
      .when(on, (e) => e
        .child(div().min_w(0).max_w(260).truncate().text_color(t.muted).child(`有事告诉 ${watch.agent.name}`))
        .child(link("agent", "换 Agent", choose))
        .child(link("pass", watch.onPass ? "检查通过也说: 是" : "检查通过也说: 否", () => scheduler("watch", JSON.stringify({ provider: it.provider, repo, number: it.number, onPass: !watch.onPass }))))
        .child(div().flex_none().text_color(t.dim).child(`${clock(watch.lookedAt)} 看过`))
        .when(Boolean(watch.woke), (x) => x.child(div().min_w(0).truncate().text_color(t.dim).child(`${clock(watch.woke.at)} 告诉过它：${watch.woke.what}`)))))
    .when(Boolean(said), (e) => e.child(div().text_color(wrong ? t.ansi1 : t.muted).child(on ? said : `已停止盯它：${said}`)))
    .when(Boolean(me.found), (e) => e.child(v_flex().gap(3).child(div().text_color(t.muted).child("有事告诉哪个 Agent？"))
      .children((me.found ?? []).slice(0, 8).map((a, i) => h_flex().id(`fg-w-a-${i}`).h(26).px(8).gap(7).items_center().rounded(5).bg(t.raised).cursor_pointer().hover((s) => s.bg(t.hover)).on_click(act(give(a)))
        .child(div().flex_none().w(6).h(6).rounded(3).bg(a.blocked ? t.ansi1 : a.ready ? t.ansi2 : t.blocked))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(a.title))
        .child(div().flex_none().max_w(170).truncate().text_color(t.muted).child(place(a) + (a.address === watch?.agent.terminal ? "（现在是它）" : "")))))
      .child(link("no", "取消", async () => { me.found = null; }))));
}
