// The part of the account picker that fixes an account to the shown repository or to its owner, so that nobody switches by hand.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { notify } from "herdr";
import { accountOf, bindPlaces } from "./forge-account.js";
import { bindForgeAccount } from "./forge-cli.js";
import { repoMatchesConfiguredHost } from "./forge-core.js";

/** `panel`: the ForgeController. Null where there is nothing to choose. */
export function bindRows(panel, ctx, t) {
  const { provider, cfg } = panel, repo = panel.effectiveRepo(ctx);
  const fitting = cfg?.profiles?.length > 1 ? cfg.profiles.filter((p) => repoMatchesConfiguredHost(repo, p.host, provider)) : [];
  const places = bindPlaces(provider, repo);
  if (!fitting.length || !places.length) return null;
  const used = accountOf(cfg, provider, repo).boundBy;

  const bind = (place, id) => (_e, cx) => {
    cx.stop_propagation();
    cx.spawn(async (cx) => {
      try { panel.showAs(ctx, cx, await bindForgeAccount(provider, place, id)); }
      catch (e) { notify({ title: "没有固定账号", body: String(e?.message ?? e), level: "error" }); }
    });
  };
  return v_flex().flex_none().mt(2).pt(4).px(8).gap(3).border_t(1).border_color(t.border)
    .child(div().text_size(9.5).text_color(t.dim).child("固定账号：不用再手动切换，仓库优先于所有者"))
    .children(places.map((place, i) => h_flex().gap(4).items_center().flex_wrap()
      .child(div().id(`fg-${provider}-bind-at-${i}`).flex_none().max_w(150).truncate().text_size(10.5).text_color(place === used ? t.foreground : t.muted)
        .tooltip(place).child(`${i ? "所有者" : "仓库"} ${place.split("/").slice(i ? 1 : -1).join("/")}`))
      .children(fitting.map((p) => {
        const on = cfg.bindings[place] === p.id;
        return h_flex().id(`fg-${provider}-bind-${i}-${p.id}`).h(20).px(6).flex_none().items_center().rounded(5).cursor_pointer().text_size(10.5)
          .bg(on ? t.selected : t.raised).text_color(on ? t.foreground : t.muted).hover((s) => s.bg(t.hover))
          .tooltip(on ? "点击取消固定" : `${place} 总是用这个账号`)
          .on_click(bind(place, on ? null : p.id)).child(`${on ? "✓ " : ""}${p.name}`);
      }))));
}
