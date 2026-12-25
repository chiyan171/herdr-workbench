// Add a machine with default per-user `--session <slug>` isolation so newly added
// remote hosts never collide on the shared `default` core daemon unless opted out.
// Derived from Herdr's built-in `machine-add` mod; non-colliding mod name `machine-add-isolated`.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextView } from "gpui-base";
import { hc, exec, home, readTextFile, theme, props, closeOverlay, shared, setShared, checking } from "herdr";
import { enterOverlay, leaveOverlay } from "./overlay-guard.js";
import { buildAddMachineArgs } from "./add-args.js";
import { defaultIsolatedSessionName, validateSessionName } from "./session-name.js";

const I = (name) => `mods/workspace-chrome/${name}.svg`;
const shellArg = (target) => (/^[a-z0-9_@%+=:,./-]+$/i.test(target) ? target : "'" + target.replace(/'/g, "'\\''") + "'");
const tint = (c, aa) => {
  const s = String(c ?? "");
  return /^#[0-9a-f]{6}$/i.test(s) ? s + aa : /^#[0-9a-f]{8}$/i.test(s) ? s.slice(0, 7) + aa : s;
};

// An Include's files, as ssh finds them: ~ is home, a relative path is
// under ~/.ssh, and a pattern matches files (through sh; none where there's no sh).
async function includeFiles(value) {
  const paths = (value.match(/"[^"]*"|\S+/g) ?? [])
    .map((p) => p.replace(/^"|"$/g, ""))
    .map((p) => (p.startsWith("~/") ? `${home()}/${p.slice(2)}` : p.startsWith("/") || /^[a-z]:[\\/]/i.test(p) ? p : `${home()}/.ssh/${p}`));
  const files = [];
  for (const p of paths) {
    if (!/[*?[]/.test(p)) {
      files.push(p);
      continue;
    }
    const glob = /^[a-z]:/i.test(p) ? p.replace(/\\/g, "/") : p;
    const r = await exec("sh", ["-c", 'IFS=; for p in "$@"; do for f in $p; do [ -f "$f" ] && printf "%s\\n" "$f"; done; done', "sh", glob]).catch(() => null);
    files.push(...(r?.stdout ?? "").split("\n").filter(Boolean));
  }
  return files;
}

// Host entries people can pick: named ones, not patterns, from the file
// and the files it includes (ssh stops 16 deep).
async function parseConfig(text, hosts = [], depth = 0) {
  let cur = null;
  for (const raw of (text ?? "").split("\n")) {
    const m = raw.trim().match(/^([^\s#=]+)\s*=?\s*(.*)$/);
    if (!m) continue;
    const [key, value] = [m[1].toLowerCase(), m[2].trim()];
    if (key === "host" || key === "match") {
      const names = key === "host" ? value.split(/\s+/).filter((h) => h && !/[*?!]/.test(h) && !hosts.some((x) => x.alias === h || x.aliases.includes(h))) : [];
      cur = names.length ? { alias: names[0], aliases: names.slice(1), hostname: null, user: null } : null;
      if (cur) hosts.push(cur);
    } else if (key === "include" && depth < 16) {
      for (const f of await includeFiles(value)) await parseConfig(await readTextFile(f).catch(() => null), hosts, depth + 1);
    } else if (cur && key === "hostname") cur.hostname = value;
    else if (cur && key === "user") cur.user = value;
  }
  return hosts;
}

export default class MachineAddIsolated extends View {
  init(_props, cx) {
    this.overlay = props()?.overlay ?? null;
    if (!checking() && this.overlay) enterOverlay(this.overlay, shared, setShared);
    this.hosts = null;
    this.added = [];
    this.state = {}; // target -> "adding" | error text
    this.pending = new Set();
    this.pendingCmds = {}; // target -> exact `hc machine add ...` fallback command
    this.refreshing = false;
    this.isolate = true;
    this.sessionName = defaultIsolatedSessionName(home());
    this.sessionError = null;
    this.sessionFocused = false;
    this.sessionInput = InputState.new({ value: this.sessionName, placeholder: "个人英文名（如 dev1）" });
    this.sessionInput.on("change", (_e, cx) => {
      this.sessionName = this.sessionInput.value();
      this.sessionError = null;
      cx.notify();
    });
    this.sessionInput.on("focus", (_e, cx) => { this.sessionFocused = true; cx.notify(); });
    this.sessionInput.on("blur", (_e, cx) => { this.sessionFocused = false; cx.notify(); });
    this.typed = "";
    this.input = InputState.new({ placeholder: "user@host" });
    this.input.on("change", (_e, cx) => { this.typed = this.input.value(); cx.notify(); });
    this.input.on("submit", (_e, cx) => this.add(this.typed, cx));
    this.inputFocused = true;
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.macs = {}; // target -> { name, core } for an added Mac
    this.opened = {};
    this.handle = cx.focus_handle();
    cx.spawn(async (cx) => {
      this.hosts = await parseConfig(await readTextFile(`${home()}/.ssh/config`).catch(() => null));
      await this.refresh();
      cx.notify();
    });
    cx.timer.every(3000, (cx) => {
      if ((!this.pending.size && !this.added.length) || this.refreshing) return;
      this.refreshing = true;
      cx.spawn(async (cx) => {
        try {
          await this.refresh();
          cx.notify();
        } finally {
          this.refreshing = false;
        }
      });
    });
  }

  async refresh() {
    const r = await hc(["machine", "ls", "--json"]).catch(() => null);
    try {
      this.added = r?.code === 0 ? (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary) : [];
    } catch {
      this.added = [];
    }
    for (const target of this.pending) {
      if (!this.isAdded(target)) continue;
      this.pending.delete(target);
      delete this.pendingCmds[target];
      delete this.state[target];
      if (this.typed.trim() === target) {
        this.input.set_value("");
        this.typed = "";
      }
      await this.checkMac(target);
    }
  }

  isAdded(target) {
    return this.added.some((m) => m.target === target || m.name === target || m.host === target);
  }

  add(target, cx) {
    target = String(target ?? "").trim();
    if (!target || this.state[target] === "adding") return;
    const built = buildAddMachineArgs(target, {
      isolate: this.isolate,
      sessionName: this.sessionName,
      json: true,
    });
    if (!built.ok) {
      this.sessionError = built.reason;
      cx.notify();
      return;
    }
    this.sessionError = null;
    this.pending.delete(target);
    delete this.pendingCmds[target];
    this.state[target] = "adding";
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await hc(built.args).catch((e) => ({ code: 1, stderr: String(e), stdout: "" }));
      let why = null;
      try {
        why = r.code === 0 ? null : (JSON.parse(r.stdout || r.stderr).error ?? { message: (r.stderr || r.stdout).trim() });
      } catch {
        why = { message: (r.stderr || r.stdout || "it didn't answer").trim() };
      }
      if (!why) {
        delete this.state[target];
        if (this.typed.trim() === target) {
          this.input.set_value("");
          this.typed = "";
        }
        await this.refresh();
        await this.checkMac(target);
      } else if (["hc_missing", "incompatible", "login_needed", "auth_failed", "host_key"].includes(why.kind) || /password|passphrase|host key|permission denied|login/i.test(why.message ?? "")) {
        const cliCmd = "hc " + built.cliArgs.map(shellArg).join(" ");
        this.pending.add(target);
        this.pendingCmds[target] = cliCmd;
        this.state[target] = `Couldn't add ${target} here: it needs you to answer something (a password, a new host key, or installing herdr-core there). Run \`${cliCmd}\` in a terminal. \`hc machine --help\` shows the options.`;
      } else {
        this.state[target] = why.message || "it didn't work";
      }
      await this.refresh();
      cx.notify();
    });
  }

  async checkMac(target) {
    const m = this.added.find((x) => x.target === target || x.name === target);
    if (!m) return;
    const r = await exec("sh", ["-c", 'uname; command -v herdr-core || echo "$HOME/.local/bin/herdr-core"'], { on: m.name }).catch(() => null);
    const [os, core] = (r?.stdout ?? "").trim().split("\n");
    if (os === "Darwin") this.macs[target] = { name: m.name, core: core ?? "~/.local/bin/herdr-core" };
  }

  logoutCard(t, m) {
    const command = `sudo loginctl enable-linger -- ${shellArg(m.logout_linger_user ?? "<user>")}`;
    return v_flex().id(`ma-logout-${m.name}`).mx(10).mb(8).p(12).gap(8).rounded(10)
      .bg(tint(t.blocked, "14")).border_1().border_color(tint(t.blocked, "40"))
      .child(div().text_size(12.8).font_semibold().text_color(t.foreground).child(`Agents on ${m.name} stop when you disconnect`))
      .child(div().text_size(12.5).line_height("18px").text_color(t.muted)
        .child("The server ends your programs when your last login closes, for example when your laptop sleeps."))
      .child(div().text_size(12.5).text_color(t.muted).child(`Run this on ${m.name} once:`))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).text_size(12).text_color(t.foreground).child(command))
        .child(div().id(`ma-logout-copy-${m.name}`).px(10).py(4).rounded(6).bg(t.raised).text_color(t.foreground)
          .text_size(12).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { cx.write_to_clipboard(command); this.copiedCommand = command; cx.notify(); })
          .child(this.copiedCommand === command ? "Copied" : "Copy")));
  }

  macCard(t, target) {
    const mac = this.macs[target];
    return v_flex()
      .mx(10)
      .mb(8)
      .p(12)
      .gap(8)
      .rounded(10)
      .bg(tint(t.blocked, "14"))
      .border_1()
      .border_color(tint(t.blocked, "40"))
      .child(div().text_size(12.8).font_semibold().text_color(t.foreground).child(`${mac.name} is a Mac: allow its folders once`))
      .child(
        div()
          .text_size(12.5)
          .line_height("18px")
          .text_color(t.muted)
          .child("macOS asks on the Mac's own screen before an agent reads Desktop, Documents or Downloads, and waits until someone answers. Give herdr-core Full Disk Access there and it never asks again: in the list, press + and pick this file:"),
      )
      .child(div().px(8).py(4).rounded(6).bg(t.background).border_1().border_color(t.border).text_size(12).text_color(t.foreground).child(mac.core))
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(
            div()
              .id(`ma-mac-${target}`)
              .h(28)
              .px(12)
              .flex()
              .items_center()
              .rounded(7)
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .text_size(12)
              .font_medium()
              .cursor_pointer()
              .hover((s) => s.opacity(0.88))
              .on_click((_e, cx) => {
                exec("open", ["x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"], { on: mac.name }).catch(() => null);
                this.opened[target] = true;
                cx.notify();
              })
              .child(`Open the setting on ${mac.name}`),
          )
          .when(Boolean(this.opened[target]), (el) => el.child(div().text_size(12).text_color(t.dim).child("It's open on the Mac's screen."))),
      );
  }

  close() {
    const ov = this.overlay ?? props()?.overlay;
    if (!checking() && ov) leaveOverlay(ov, shared, setShared);
    closeOverlay(ov);
  }

  key(e, cx) {
    if (e.key === "escape") { this.close(); cx.stop_propagation(); }
  }

  message(t, target) {
    const text = String(this.state[target]).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const command = this.pendingCmds[target] || `hc machine add ${shellArg(target)}`;
    return v_flex().gap(5)
      .child(div().text_size(12).text_color(t.blocked).child(TextView.html(`ma-message-${target}`, `<span>${text}</span>`).selectable(true)))
      .when(this.pending.has(target), (el) => el.child(h_flex().child(div()
        .id(`ma-copy-${target}`).px(10).py(4).rounded(6).bg(t.raised).text_color(t.foreground)
        .text_size(12).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { cx.write_to_clipboard(command); this.copiedCommand = command; cx.notify(); })
        .child(this.copiedCommand === command ? "Copied" : "Copy"))));
  }

  isolationCard(t) {
    const check = this.isolate ? validateSessionName(this.sessionName) : null;
    const err = this.isolate ? (this.sessionError || (!check.ok ? check.reason : null)) : null;
    return v_flex()
      .id("ma-isolation-card")
      .mt(12)
      .p(10)
      .gap(7)
      .rounded(9)
      .bg(t.background)
      .border_1()
      .border_color(err ? (t.blocked ?? t.ansi1 ?? t.border) : t.border)
      .child(
        h_flex()
          .id("ma-isolate-toggle")
          .gap(8)
          .items_center()
          .cursor_pointer()
          .on_click((_e, cx) => {
            this.isolate = !this.isolate;
            this.sessionError = null;
            cx.notify();
          })
          .child(
            h_flex()
              .size(15)
              .flex_none()
              .items_center()
              .justify_center()
              .rounded(4)
              .border_1()
              .border_color(this.isolate ? t.accent : t.input)
              .bg(this.isolate ? t.accent : t.raised)
              .text_size(10.5)
              .font_semibold()
              .text_color(t.solid_foreground ?? t.background)
              .child(this.isolate ? "✓" : ""),
          )
          .child(div().flex_1().min_w(0).text_size(12.2).font_medium().text_color(t.foreground).child("默认启用专属 Session 隔离（推荐，防多人串会话）")),
      )
      .when(this.isolate, (el) => el
        .child(
          h_flex()
            .gap(8)
            .items_center()
            .child(div().flex_none().text_size(11.5).text_color(t.dim).child("Session 名"))
            .child(
              Input.new(this.sessionInput)
                .flex_1()
                .h(28)
                .px(8)
                .rounded(6)
                .border_1()
                .border_color(err ? (t.blocked ?? t.ansi1 ?? t.accent) : this.sessionFocused ? t.accent : t.input)
                .bg(t.popover)
                .text_size(12.2)
                .text_color(t.foreground),
            ),
        )
        .child(
          div()
            .text_size(11)
            .text_color(err ? (t.blocked ?? t.ansi1 ?? t.muted) : t.dim)
            .child(err || "远端将启动独立 herdr-core 实例，互不干扰"),
        ))
      .when(!this.isolate, (el) => el.child(
        div()
          .text_size(11)
          .text_color(t.working ?? t.muted)
          .child("已切回共享 default（仅建议独享个人机使用）"),
      ));
  }

  row(t, target, label, sub) {
    const st = this.state[target];
    const done = this.isAdded(target);
    const machine = this.added.find((m) => m.target === target || m.name === target || m.host === target);
    const sessLabel = machine?.session ? `@${machine.session}` : "default";
    const right = done
      ? h_flex()
          .gap(6)
          .items_center()
          .child(
            div()
              .px(6)
              .py(1)
              .rounded(4)
              .bg(t.raised)
              .text_size(10.5)
              .text_color(machine?.session ? t.muted : t.dim)
              .child(sessLabel),
          )
          .child(h_flex().gap(4).items_center().text_size(12).text_color(t.ansi2).child(svg(I("circle-check")).size(13)).child("Added"))
      : st === "adding"
        ? h_flex().gap(6).items_center().text_size(12).text_color(t.muted).child(svg(I("spinner")).size(12).text_color(t.working).spin(900)).child("Connecting")
        : div()
            .id(`ma-add-${target}`)
            .px(10)
            .h(26)
            .flex()
            .items_center()
            .rounded(7)
            .border_1()
            .border_color(t.input)
            .bg(t.raised)
            .text_size(12)
            .font_medium()
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.add(target, cx))
            .child("Add");
    const idle = !done && !st;
    return v_flex()
      .flex_none()
      .child(
        h_flex()
          .id(`ma-row-${target}`)
          .h(40)
          .px(10)
          .gap(10)
          .items_center()
          .rounded(8)
          .hover((s) => s.bg(t.hover))
          .when(idle, (el) => el.cursor_pointer().on_click((_e, cx) => this.add(target, cx)))
          .child(svg(I("server")).size(15).text_color(t.muted))
          .child(div().flex_none().text_size(13).text_color(t.foreground).child(label))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(sub ?? ""))
          .child(right),
      )
      .when(typeof st === "string" && st !== "adding", (el) => el.child(div().px(35).pb(6).child(this.message(t, target))))
      .when(Boolean(this.macs[target]), (el) => el.child(this.macCard(t, target)))
      .when(machine?.keeps_running_after_logout === false, (el) => el.child(this.logoutCard(t, machine)));
  }

  render() {
    const t = theme();
    const hosts = this.hosts ?? [];
    return v_flex()
      .id("machine-add-isolated")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .w_full()
      .min_h(0)
      .p(18)
      .bg(t.popover)
      .text_color(t.foreground)
      .child(h_flex().items_center().child(div().flex_1().text_size(15).font_semibold().child("Add a machine")).child(div().id("ma-esc").px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => this.close()).child("Esc")))
      .child(
        div()
          .pt(6)
          .text_size(12.8)
          .line_height("19px")
          .text_color(t.muted)
          .child("A VPS, a Mac mini, a box at home: Herdr reaches it over ssh, and agents there keep running while your laptop sleeps."),
      )
      .child(this.isolationCard(t))
      .child(div().pt(14).pb(6).text_size(11.5).font_medium().text_color(t.dim).child(hosts.length ? "From your ssh config" : "Your ssh config lists no hosts"))
      .child(
        v_flex()
          .id("ma-hosts")
          .max_h(240)
          .min_h(0)
          .flex_shrink(1)
          .overflow_y_scroll()
          .children(
            this.hosts === null
              ? [div().px(10).py(8).text_size(12.5).text_color(t.dim).child("Reading ~/.ssh/config…")]
              : hosts.filter((h) => !this.isAdded(h.alias)).map((h) => this.row(t, h.alias, h.alias, [h.user, h.hostname].filter(Boolean).join("@") || (h.aliases.length ? `also ${h.aliases.join(", ")}` : ""))),
          ),
      )
      .when(this.added.length > 0, (el) => el.child(v_flex().id("ma-added").max_h(240).min_h(0).overflow_y_scroll()
        .children(this.added.map((m) => this.row(t, m.target, m.name, m.target)))))
      .child(div().pt(14).pb(6).text_size(11.5).font_medium().text_color(t.dim).child("Or type how ssh reaches it"))
      .child(
        h_flex()
          .gap(8)
          .child(
            Input.new(this.input)
              .flex_1()
              .h(34)
              .px(10)
              .gap(6)
              .items_center()
              .rounded(8)
              .border_1()
              .border_color(this.inputFocused ? t.accent : t.input)
              .bg(t.background)
              .text_size(13)
              .text_color(t.foreground),
          )
          .child(
            div()
              .id("ma-add-typed")
              .h(34)
              .px(14)
              .flex()
              .items_center()
              .rounded(8)
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .text_size(12.5)
              .font_medium()
              .when(!this.typed.trim(), (el) => el.opacity(0.4))
              .cursor_pointer()
              .on_click((_e, cx) => this.add(this.typed, cx))
              .child("Add"),
          ),
      )
      .when(Boolean(this.typed.trim() && this.state[this.typed.trim()]), (el) => el.child(div().pt(6).child(this.message(t, this.typed.trim()))));
  }
}
