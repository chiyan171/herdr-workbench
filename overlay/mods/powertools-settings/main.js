import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, TextareaState, ScrollHandle } from "gpui-base";
import { appHome, checking, closeOverlay, exec, home, keys, pickFolder, props, readTextFile, settings, shared, setShared, theme, window, writeTextFile } from "herdr";
import * as fs from "fs/promises";
import * as apps from "./apps.js";
import { EN, bindEscape, formSaved, keepDraft, leaveForm, leaveKey, leaveQuestion, openKept } from "./leave-guard.js";
import { findNodeBin } from "./platform-runtime.js";
import { button, caption, card, heading, icon, input, row, toggle } from "./ui.js";
import { scrollLane } from "./scroll-lane.js";
import { enterOverlay, leaveOverlay } from "./overlay-guard.js";

const FILE = "external-apps.json";
const DRAFTS = "powertools-settings.drafts"; // launcher forms that were closed unsaved (leave-guard.js)
const FIELDS = ["label", "id", "program", "args", "at", "extensions"];
const DIR = "quick-actions.scriptDir", TIMEOUT = "quick-actions.timeoutMin";
const COLLECT_DEVCONTAINERS = "agent-usage.collectDevcontainers";
const WEB_OPEN_POLICY = "web.openPolicy";
const WEB_ENGINE = "web.engine";
const WEB_LAYOUT_FIX = "web.layoutFix";
const WEB_VIEWPORT_PRESET = "web.viewportPreset";
const WEB_EXTERNAL_BROWSER = "web.externalBrowser";
const WEB_PREFS_FILE = "data/browser-annotator/web-prefs.json";
const WEB_POLICIES = new Set(["builtin", "split", "external"]);
const WEB_ENGINES = new Set(["auto", "native", "terminal-browser", "external"]);
const WEB_PRESETS = new Set(["auto", "zoom-110", "zoom-125"]);
const DEFAULT_DIR = "~/.config/herdr-app/data/quick-actions/scripts";
const sections = { apps: ["External Apps", "layers"], web: ["网页与 HTML", "layers"], quick: ["Quick Actions", "terminal"], usage: ["Agent Usage", "usage"], guide: ["Agent 指南", "terminal"] };
const GUIDE_STATE = { ours: "已放好", theirs: "你自己的文件，没动它", missing: "没有", removed: "已删除" };
const osNames = { macos: "macOS", linux: "Linux", windows: "Windows" };
const message = err => String(err?.message ?? err);
const effectiveTimeout = () => Number(shared(TIMEOUT)) > 0 ? Number(shared(TIMEOUT)) : 30;

export default class PowerToolsSettings extends View {
  init(_p, cx) {
    const p = props() ?? {};
    this.overlay = p.overlay;
    this.section = Object.hasOwn(sections, p.section) ? p.section : "apps";
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.bodyScroll = ScrollHandle.new();
    this.platform = window()?.platform ?? "macos";
    this.timeout = InputState.new({ value: String(effectiveTimeout()) });
    this.timeoutBase = shared(TIMEOUT);
    this.timeout.on("submit", (_e, cx) => this.saveTimeout(cx));
    this.doc = apps.readApps(null);
    this.picker = null;
    this.installedCache = null;
    if (!checking()) {
      if (this.overlay) enterOverlay(this.overlay, shared, setShared);
      else setShared("herdr.modalOpen", true);
      bindEscape("powertools-settings", keys(), cx);
      this.load(cx);
      if (this.section === "guide") this.setGuide("status", cx);
    }
  }

  close() {
    if (this.unsaved()) keepDraft(DRAFTS, this.formDraft(), EN);
    if (!checking()) {
      if (this.overlay) leaveOverlay(this.overlay, shared, setShared);
      else setShared("herdr.modalOpen", false);
    }
    this.bodyScroll?.release?.();
    this.timeout?.release?.();
  }

  load(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(`${appHome()}/${FILE}`);
        this.doc = apps.readApps(text);
        this.expected = text;
        this.error = "";
        this.reset = false;
        if (!this.form) openKept(this, DRAFTS, cx, (kept, cx) => this.openKeptForm(kept, cx), EN);
      } catch (e) { this.doc = null; this.error = message(e); }
      if (!WEB_POLICIES.has(shared(WEB_OPEN_POLICY)) || !WEB_ENGINES.has(shared(WEB_ENGINE))) {
        try {
          const raw = await readTextFile(`${appHome()}/${WEB_PREFS_FILE}`);
          if (raw !== null) {
            const parsed = JSON.parse(raw);
            if (WEB_POLICIES.has(parsed?.openPolicy)) setShared(WEB_OPEN_POLICY, parsed.openPolicy);
            if (WEB_ENGINES.has(parsed?.engine)) setShared(WEB_ENGINE, parsed.engine);
            if (typeof parsed?.layoutFix === "boolean") setShared(WEB_LAYOUT_FIX, parsed.layoutFix);
            if (WEB_PRESETS.has(parsed?.viewportPreset)) setShared(WEB_VIEWPORT_PRESET, parsed.viewportPreset);
            if (parsed?.externalBrowser) setShared(WEB_EXTERNAL_BROWSER, parsed.externalBrowser);
          }
        } catch {}
      }
      this.busy = false;
      cx.notify();
    });
  }

  save(cx, next) {
    if (this.busy || !this.doc) return;
    const doc = { ...next };
    if (!doc.disabledApps?.length) delete doc.disabledApps;
    const text = JSON.stringify(doc, null, 2) + "\n";
    try { apps.readApps(text); }
    catch (e) { this.error = message(e); cx.notify(); return; }
    const prevDoc = this.doc;
    const prevExpected = this.expected;
    const prevForm = this.form;
    this.doc = doc;
    this.form = null;
    this.reset = false;
    this.error = "";
    this.busy = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        await writeTextFile(`${appHome()}/${FILE}`, text, prevExpected);
        this.expected = text;
        this.busy = false;
        formSaved(this, cx);
      } catch (e) {
        this.doc = prevDoc;
        this.form = prevForm;
        this.leaving = null;
        this.error = `Could not save ${FILE}. ${message(e)}. Reload to read the current file.`;
        this.busy = false;
        cx.notify();
      }
    });
  }

  edit(entry, cx) {
    const spec = entry?.launch?.[this.platform];
    const field = (value, placeholder) => InputState.new({ value: value ?? "", placeholder });
    this.form = {
      original: entry, file: !entry || entry.targets.includes("file"), folder: !entry || entry.targets.includes("folder"),
      bundle: Boolean(spec?.bundle),
      id: field(entry?.id, "zed"), label: field(entry?.label, "Zed"),
      program: field(spec?.bundle ?? spec?.command, "Executable or bundle identifier"),
      extensions: field(entry?.extensions?.join(", "), ".md, .txt"),
      args: TextareaState.new({ value: (spec?.args ?? ["{path}"]).join("\n") }),
      at: TextareaState.new({ value: (spec?.at ?? []).join("\n") }),
    };
    for (const k of FIELDS) this.form[k].on("focus", () => { this.field = this.form?.[k]; });
    this.opened = JSON.stringify(this.formDraft());
    this.reset = false;
    this.error = "";
    this.form.label.focus();
    cx.notify();
  }

  formDraft() {
    const { original, file, folder, bundle, ...fields } = this.form;
    return { original, file, folder, bundle, values: FIELDS.map((k) => fields[k].value()) };
  }

  openKeptForm({ original, file, folder, bundle, values }, cx) {
    this.edit(original, cx);
    Object.assign(this.form, { file, folder, bundle });
    FIELDS.forEach((k, i) => this.form[k].set_value(values[i]));
  }

  // leave-guard.js asks these before the form goes.
  get saving() { return this.busy; }
  unsaved() { return Boolean(this.form) && JSON.stringify(this.formDraft()) !== this.opened; }
  saveForm(cx) { this.section = "apps"; this.finish(cx); }
  endForm() { this.form = null; this.error = ""; }
  leave(cx) { leaveForm(this, cx, () => closeOverlay(this.overlay)); }

  finish(cx) {
    const f = this.form;
    const values = {};
    for (const k of FIELDS) values[k] = f[k].value();
    const entry = apps.launcher(f.original, this.platform, { ...values, bundle: f.bundle, file: f.file, folder: f.folder });
    this.save(cx, apps.saveLauncher(this.doc, f.original, entry));
  }

  formView(t) {
    const f = this.form;
    const field = (label, key, multi = false) => v_flex().gap(4).child(div().text_size(12).text_color(t.muted).child(label)).child(input(t, f[key], multi));
    const flag = (id, label) => h_flex().items_center().gap(6)
      .child(toggle(t, id, label, f[id], cx => { f[id] = !f[id]; cx.notify(); })).child(label);
    return v_flex().gap(10).text_size(13)
      .child(div().font_semibold().text_size(16).child(f.original ? "Edit launcher" : "Add a custom launcher"))
      .child(h_flex().gap(10).child(div().flex_1().min_w(0).child(field("Menu name", "label")))
        .child(div().flex_1().min_w(0).child(field("Unique ID", "id"))))
      .child(h_flex().gap(16).child(flag("file", "Files")).child(flag("folder", "Folders")))
      .child(field("File extensions (optional)", "extensions"))
      .when(this.platform === "macos", el => el.child(flag("bundle", "Use a macOS app bundle")))
      .child(field(f.bundle ? "Bundle identifier" : `Command on ${osNames[this.platform]}`, "program"))
      .when(!f.bundle, el => el.child(field("Arguments · one per line", "args", true))
        .child(field("Search match arguments · optional, one per line", "at", true))
        .child(div().text_size(12).text_color(t.dim).child("Use {path} and {repo} for paths, and {line} and {column} for search matches.")))
      .child(h_flex().gap(8)
        .child(button(t, "save-launcher", "Save launcher", this.busy ? null : cx => this.finish(cx), null, true))
        .child(button(t, "cancel-launcher", "Cancel", this.busy ? null : cx => leaveForm(this, cx, () => {}))));
  }

  appRow(t, entry, i, on) {
    const id = apps.appId(entry), label = apps.appLabel(entry);
    const action = fn => this.busy ? null : fn;
    const controls = h_flex().gap(3).items_center();
    if (on) {
      controls.child(button(t, id + "-up", "Move up", action(i > 0 && (cx => this.save(cx, apps.move(this.doc, i, -1)))), "up"))
        .child(button(t, id + "-down", "Move down", action(i < this.doc.apps.length - 1 && (cx => this.save(cx, apps.move(this.doc, i, 1)))), "down"));
    }
    if (typeof entry !== "string") controls.child(button(t, id + "-edit", "Edit launcher", action(cx => this.edit(entry, cx)), "square-pen"));
    controls.child(toggle(t, id + "-toggle", (on ? "Disable " : "Enable ") + label, on, cx => this.save(cx, apps.toggle(this.doc, entry, !on))));
    return row(t, label, typeof entry === "string" ? "Built-in preset" : entry.launch[this.platform]?.command ?? entry.launch[this.platform]?.bundle ?? "Configured for another platform", controls);
  }

  openAppPicker(cx) {
    const qInput = InputState.new({ placeholder: "搜索本机已安装应用（名称或 Bundle ID）…" });
    qInput.on("change", (_e, cx) => { if (this.picker) { this.picker.query = qInput.value(); cx.notify(); } });
    this.picker = {
      loading: !this.installedCache,
      query: "",
      input: qInput,
      items: this.installedCache ?? [],
      error: "",
    };
    this.form = null;
    this.reset = false;
    qInput.focus();
    cx.notify();
    if (this.installedCache) return;
    cx.spawn(async (cx) => {
      try {
        const script = `for dir in /Applications "$HOME/Applications" /System/Applications; do
  [ -d "$dir" ] || continue
  for app in "$dir"/*.app; do
    [ -d "$app" ] || continue
    plist="$app/Contents/Info.plist"
    [ -f "$plist" ] || continue
    bid=$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$plist" 2>/dev/null || true)
    [ -n "$bid" ] || continue
    name=$(basename "$app" .app)
    printf '%s\\t%s\\t%s\\n' "$name" "$bid" "$app"
  done
done`;
        const r = await exec("sh", ["-c", script], { timeout: 8000 });
        const list = apps.parseInstalledAppsOutput(r.stdout || "");
        this.installedCache = list;
        if (this.picker) {
          this.picker.items = list;
          this.picker.loading = false;
        }
      } catch (e) {
        if (this.picker) {
          this.picker.loading = false;
          this.picker.error = message(e);
        }
      }
      cx.notify();
    });
  }

  pickerView(t) {
    const pk = this.picker;
    const q = pk.query.trim().toLowerCase();
    const list = q
      ? pk.items.filter((a) => a.name.toLowerCase().includes(q) || a.bundle.toLowerCase().includes(q))
      : pk.items;
    const enabledBundles = new Set(
      (this.doc?.apps ?? []).flatMap((entry) => {
        if (typeof entry !== "string") {
          const b = entry?.launch?.macos?.bundle;
          return b ? [String(b).toLowerCase()] : [];
        }
        return [];
      }),
    );
    const enabledIds = new Set((this.doc?.apps ?? []).map(apps.appId));
    const isAdded = (item) => {
      const b = item.bundle.toLowerCase();
      if (enabledBundles.has(b)) return true;
      if (b === "com.microsoft.vscode" && enabledIds.has("vscode")) return true;
      if (b === "md.obsidian" && enabledIds.has("obsidian")) return true;
      if (b === "com.apple.textedit" && enabledIds.has("textedit")) return true;
      return false;
    };
    const shown = list.slice(0, 80);
    return v_flex().w_full().gap(12).text_size(13)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().font_semibold().text_size(16).child("从本机应用添加"))
        .child(button(t, "picker-refresh", "重新扫描", cx => { this.installedCache = null; this.openAppPicker(cx); }))
        .child(button(t, "picker-back", "返回", cx => { this.picker = null; cx.notify(); })))
      .child(input(t, pk.input))
      .when(Boolean(pk.error), (el) => el.child(caption(t, pk.error, t.blocked)))
      .child(pk.loading
        ? div().p(12).text_size(12.5).text_color(t.dim).child("正在扫描 /Applications 与系统应用目录…")
        : shown.length === 0
          ? div().p(12).text_size(12.5).text_color(t.dim).child("未找到匹配的本机应用")
          : card(t, shown.map((item, idx) => {
            const added = isAdded(item);
            return row(t, item.name, item.bundle, added
              ? div().px(8).py(3).rounded(5).bg(t.raised).text_size(11.5).text_color(t.dim).child("已启用")
              : button(t, `pick-app-${idx}`, "添加", this.busy ? null : cx => {
                this.save(cx, apps.addInstalledApp(this.doc, item));
              }, null, true));
          })))
      .when(list.length > shown.length, (el) => el.child(caption(t, `仅显示前 ${shown.length} / ${list.length} 项，请输入关键词缩小范围。`)));
  }

  external(t) {
    if (this.form) return this.formView(t);
    if (this.picker) return this.pickerView(t);
    if (!this.doc) return div().text_size(13).child(`Check ${FILE} and reload it to edit the menu.`);
    const act = fn => this.busy ? null : fn;
    const disabled = apps.inactive(this.doc, this.platform);
    const enabled = this.doc.apps.map((entry, i) => this.appRow(t, entry, i, true));
    return v_flex().w_full().gap(26)
      .child(v_flex().w_full().child(heading(t, "Open in menus"))
        .child(card(t, enabled.length ? enabled : [row(t, "No apps", "The Open in menus show no apps.", div())]))
        .child(caption(t, "Choose which apps appear in the Open in menus in Files, Search and Spaces.")))
      .when(disabled.length > 0, el => el.child(v_flex().w_full().child(heading(t, "Available to enable"))
        .child(card(t, disabled.map((entry, i) => this.appRow(t, entry, i, false))))))
      .child(v_flex().w_full().gap(12)
        .child(h_flex().gap(8).flex_wrap()
          .when(this.platform === "macos", el => el.child(button(t, "pick-installed-app", "从本机应用添加…", act(cx => this.openAppPicker(cx)), null, true)))
          .child(button(t, "add-launcher", "Add launcher…", act(cx => this.edit(null, cx))))
          .child(button(t, "restore-defaults", "Restore defaults…", act(cx => { this.reset = true; cx.notify(); })))));
  }

  saveTimeout(cx) {
    const value = Number(this.timeout.value());
    if (!Number.isFinite(value) || value <= 0) this.quickError = "Enter a timeout greater than zero minutes.";
    else if (shared(TIMEOUT) !== this.timeoutBase) {
      this.timeoutBase = shared(TIMEOUT);
      this.timeout.set_value(String(effectiveTimeout()));
      this.quickError = "The timeout changed elsewhere. The current value is shown.";
    } else {
      setShared(TIMEOUT, value);
      this.timeoutBase = value;
      this.quickError = "";
    }
    cx.notify();
  }

  quick(t) {
    const dir = shared(DIR);
    return v_flex().w_full().child(card(t, [row(t, "Agent-written scripts", dir || DEFAULT_DIR,
      h_flex().gap(5).child(button(t, "pick-dir", "Choose folder…", cx => {
        cx.spawn(async cx => {
          try {
            const path = await pickFolder({ prompt: "Folder for agent-written scripts" });
            if (path) setShared(DIR, path);
            this.quickError = "";
          } catch (e) { this.quickError = message(e); }
          cx.notify();
        });
      })).when(Boolean(dir), el => el.child(button(t, "default-dir", "Reset", () => setShared(DIR, null))))),
      row(t, "Background job timeout", "Minutes before Quick Actions stops a new background job. Default is 30.",
        h_flex().gap(6).items_center().child(div().w(66).child(input(t, this.timeout)))
          .child(button(t, "save-timeout", "Apply", cx => this.saveTimeout(cx))))]))
      .when(Boolean(this.quickError), el => el.child(caption(t, this.quickError, t.blocked)));
  }

  /** Asks agent-guide.mjs to put the guide in place, take it away, or say how it is. */
  setGuide(verb, cx) {
    if (this.guideBusy) return;
    this.guideBusy = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const node = await findNodeBin({ exec, home: home(), appHome: appHome(), platform: this.platform });
        if (!node) throw new Error("没有找到 Node.js，请先安装 22.5 或更新的版本");
        const res = await exec(node, [`${appHome()}/mods/powertools-settings/agent-guide.mjs`, verb, appHome()], { timeout: 15000 });
        if (res.code !== 0) throw new Error(res.stderr?.trim() || "没有回应");
        this.guide = JSON.parse(res.stdout);
        this.guideError = "";
      } catch (e) { this.guideError = message(e); }
      this.guideBusy = false;
      cx.notify();
    });
  }

  guideView(t) {
    const on = Boolean(this.guide?.on);
    return v_flex().w_full()
      .child(card(t, [row(t, "教 Agent 用 Herdr",
        "给 Claude Code、Codex 和 OpenCode 放一份说明：找别的 Agent 帮忙、把网页和文件打开给你看、建定时任务。另加 reviewer 和 implementer 两个 hc 角色。只新增下面这些文件，你自己的同名文件不会动，关掉就删除。",
        toggle(t, "agent-guide", on ? "关闭并删除这些文件" : "放好这些文件", on, cx => this.setGuide(on ? "off" : "on", cx)))]))
      .children((this.guide?.files ?? []).map(f => caption(t, `${GUIDE_STATE[f.state]}　${f.path}`, on && f.state === "ours" ? t.foreground : t.muted)))
      .child(caption(t, "开着的 Agent 要重新启动才会看到。Agent 建的任务不会跳过权限；直接执行命令的任务要你在「定时任务」里开启。"))
      .when(Boolean(this.guideError), el => el.child(caption(t, this.guideError, t.blocked)));
  }

  usage(t) {
    const on = shared(COLLECT_DEVCONTAINERS) !== false;
    return card(t, [row(t, "Collect devcontainer usage",
      "Use Docker to find Claude Code and Codex sessions on this computer and connected machines. Changes apply on the next Agent Usage refresh.",
      toggle(t, "collect-devcontainers", on ? "Turn off devcontainer usage collection" : "Turn on devcontainer usage collection", on,
        () => setShared(COLLECT_DEVCONTAINERS, shared(COLLECT_DEVCONTAINERS) === false)))]);
  }

  saveWebPrefs(patch, cx) {
    const cur = {
      openPolicy: WEB_POLICIES.has(shared(WEB_OPEN_POLICY)) ? shared(WEB_OPEN_POLICY) : "builtin",
      engine: WEB_ENGINES.has(shared(WEB_ENGINE)) ? shared(WEB_ENGINE) : "auto",
      layoutFix: shared(WEB_LAYOUT_FIX) !== false,
      viewportPreset: WEB_PRESETS.has(shared(WEB_VIEWPORT_PRESET)) ? shared(WEB_VIEWPORT_PRESET) : "auto",
      externalBrowser: shared(WEB_EXTERNAL_BROWSER) ?? "system",
    };
    const next = { ...cur, ...patch };
    setShared(WEB_OPEN_POLICY, next.openPolicy);
    setShared(WEB_ENGINE, next.engine);
    setShared(WEB_LAYOUT_FIX, next.layoutFix);
    setShared(WEB_VIEWPORT_PRESET, next.viewportPreset);
    setShared(WEB_EXTERNAL_BROWSER, next.externalBrowser);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const abs = `${appHome()}/${WEB_PREFS_FILE}`;
        await fs.mkdir(`${appHome()}/data/browser-annotator`, { recursive: true });
        const curRaw = await readTextFile(abs);
        await writeTextFile(abs, JSON.stringify(next, null, 2) + "\n", curRaw);
      } catch (e) {
        this.error = `Could not save web preferences: ${message(e)}`;
        cx.notify();
      }
      try {
        const rawD = await readTextFile(`${appHome()}/data/browser-annotator/daemon.json`);
        if (rawD) {
          const st = JSON.parse(rawD);
          if (st?.port && st?.token) {
            const req = fetch(`http://127.0.0.1:${st.port}/compat`, {
              method: "POST",
              headers: { "Content-Type": "application/json", "x-annotator-token": st.token },
              body: JSON.stringify(next),
            });
            await Promise.race([req, cx.sleep(4000)]).catch(() => {});
          }
        }
      } catch {}
    });
  }

  pickExternalBrowser(cx) {
    if (this.platform !== "macos") return;
    cx.spawn(async (cx) => {
      try {
        const res = await exec(
          "osascript",
          ["-e", 'set f to choose file of type {"app"} default location (POSIX file "/Applications") with prompt "选择外部浏览器应用"\nset p to POSIX path of f\nset n to do shell script "basename " & quoted form of p & " .app"\nset b to do shell script "mdls -name kMDItemCFBundleIdentifier -raw " & quoted form of p\nreturn n & "\t" & b'],
          { timeout: 60000 },
        ).catch(() => null);
        const line = String(res?.stdout ?? "").trim();
        if (!line || !line.includes("\t")) return;
        const [name, bundle] = line.split("\t").map((s) => s.trim());
        if (!bundle || bundle === "(null)") return;
        this.saveWebPrefs({ externalBrowser: { id: apps.slugifyAppId(name, new Set()), name, bundle } }, cx);
      } catch {}
    });
  }

  webSettings(t) {
    const policy = WEB_POLICIES.has(shared(WEB_OPEN_POLICY)) ? shared(WEB_OPEN_POLICY) : "builtin";
    const engine = WEB_ENGINES.has(shared(WEB_ENGINE)) ? shared(WEB_ENGINE) : "auto";
    const layoutFix = shared(WEB_LAYOUT_FIX) !== false;
    const preset = WEB_PRESETS.has(shared(WEB_VIEWPORT_PRESET)) ? shared(WEB_VIEWPORT_PRESET) : "auto";
    const extBrowser = shared(WEB_EXTERNAL_BROWSER) ?? "system";
    const extLabel = (extBrowser && typeof extBrowser === "object" && extBrowser.name) ? extBrowser.name : "系统默认浏览器";
    const isSystemBrowser = !extBrowser || extBrowser === "system" || extBrowser?.id === "system";
    return v_flex().w_full().gap(16)
      .child(v_flex().w_full().child(heading(t, "内置网页渲染引擎"))
        .child(card(t, [
          row(
            t,
            "渲染引擎选择",
            "自动/原生模式在 macOS 启用 120 FPS Metal GPU WKWebView（<3% CPU、零 PTY 压缩卡顿、原生标注直连）；可随时一键切换回旧版 terminal-browser 或外部浏览器。",
            h_flex().gap(6).items_center()
              .child(button(t, "web-eng-auto", "自动 (120 FPS)", (cx) => this.saveWebPrefs({ engine: "auto" }, cx), null, engine === "auto"))
              .child(button(t, "web-eng-native", "原生 WKWebView", (cx) => this.saveWebPrefs({ engine: "native" }, cx), null, engine === "native"))
              .child(button(t, "web-eng-tb", "terminal-browser", (cx) => this.saveWebPrefs({ engine: "terminal-browser" }, cx), null, engine === "terminal-browser"))
              .child(button(t, "web-eng-ext", "外部", (cx) => this.saveWebPrefs({ engine: "external" }, cx), null, engine === "external")),
          ),
        ])))
      .child(v_flex().w_full().child(heading(t, "外部浏览器配置"))
        .child(card(t, [
          row(
            t,
            `当前外部浏览器：${extLabel}`,
            "有配置优先使用所选浏览器，未配置或该应用未安装时自动回退系统默认浏览器（open / xdg-open）。",
            h_flex().gap(6).items_center()
              .child(button(t, "web-ext-sys", "系统默认", (cx) => this.saveWebPrefs({ externalBrowser: "system" }, cx), null, isSystemBrowser))
              .when(this.platform === "macos", (el) => el.child(button(t, "web-ext-pick", "从本机应用选择…", (cx) => this.pickExternalBrowser(cx)))),
          ),
        ])))
      .child(v_flex().w_full().child(heading(t, "网页与 HTML 打开策略"))
        .child(card(t, [
          row(
            t,
            "内置优化模式（默认）",
            `在 Herdr 内置 terminal-browser 打开所有网页与 HTML，并自动应用排版与控件兼容修复；顶部栏保留一键「外部打开（${extLabel}）」。`,
            toggle(t, "web-pol-builtin", "切换为内置优化模式", policy === "builtin", (cx) => this.saveWebPrefs({ openPolicy: "builtin" }, cx)),
          ),
          row(
            t,
            `智能分流模式（本地内置 · 外网 ${extLabel}）`,
            `本地 HTML 文件与本机/内网看板（127.0.0.1 / localhost / 内网 IP）在 Herdr 内置打开，外部互联网网址直达 ${extLabel}。`,
            toggle(t, "web-pol-split", "切换为智能分流模式", policy === "split", (cx) => this.saveWebPrefs({ openPolicy: "split" }, cx)),
          ),
          row(
            t,
            `外部原生浏览器模式（${extLabel}）`,
            `所有网页链接与 HTML 文件直接用 ${extLabel} 打开（100% 原生排版零跑版）；需要标注时仍可手动点进浏览器标注。`,
            toggle(t, "web-pol-external", "切换为外部原生浏览器模式", policy === "external", (cx) => this.saveWebPrefs({ openPolicy: "external" }, cx)),
          ),
        ])))
      .child(v_flex().w_full().child(heading(t, "内置浏览器渲染与清晰度"))
        .child(card(t, [
          row(
            t,
            "自动修复内置浏览器控件与版面兼容",
            "自动消除 terminal-browser 强注入 base-select 导致的自定义下拉框双箭头叠影等 UI 冲突（零改动原始 HTML 文件，实时生效）。",
            toggle(t, "web-layout-fix", layoutFix ? "关闭内置排版修复" : "开启内置排版修复", layoutFix, (cx) => this.saveWebPrefs({ layoutFix: !layoutFix }, cx)),
          ),
          row(
            t,
            "内置网页默认缩放预设",
            "补偿 Herdr 宽屏或 0.8x 全局缩放导致的字体偏小与卡片拉伸，也可在网页标题栏一键循环切换。",
            h_flex().gap(6).items_center()
              .child(button(t, "web-z-auto", "100%", (cx) => this.saveWebPrefs({ viewportPreset: "auto" }, cx), null, preset === "auto"))
              .child(button(t, "web-z-110", "110%", (cx) => this.saveWebPrefs({ viewportPreset: "zoom-110" }, cx), null, preset === "zoom-110"))
              .child(button(t, "web-z-125", "125%", (cx) => this.saveWebPrefs({ viewportPreset: "zoom-125" }, cx), null, preset === "zoom-125")),
          ),
        ])));
  }

  render() {
    const t = theme();
    // Herdr 0.1.19's Settings: as tall as 620 px or 85% of the window, and a
    // narrower navigation when the window is under 700 px.
    const viewport = globalThis.window?.viewport_size?.() ?? { width: 880 / 0.85, height: 620 / 0.85 };
    const zoom = settings()?.zoom || 1;
    const compact = viewport.width / zoom < 700;
    const nav = v_flex().min_h_full().p(10).gap(2)
      .child(div().px(10).pt(6).pb(12).text_size(16).font_semibold().text_color(t.foreground).child("Power Tools Settings"));
    for (const [id, [label, glyph]] of Object.entries(sections)) {
      const on = id === this.section;
      nav.child(h_flex().id("section-" + id).gap(10).px(10).py(7).items_center().rounded(7).cursor_pointer()
        .bg(on ? t.raised : "#00000000").hover(s => s.bg(t.hover))
        .on_click((_e, cx) => { this.section = id; if (id === "guide") this.setGuide("status", cx); this.bodyScroll?.scroll_to_item?.(0); this.handle.focus(); cx.notify(); })
        .child(icon(glyph, 15).text_color(on ? t.accent : t.dim))
        .child(div().flex_1().min_w(0).text_size(13.5).text_color(on ? t.foreground : t.muted).child(label)));
    }
    const body = v_flex().px(compact ? 14 : 28).py(compact ? 16 : 22).gap(18)
      .child(h_flex().items_center().child(div().flex_1().text_size(21).font_semibold().child(sections[this.section][0]))
        .child(button(t, "close-settings", "Close settings", cx => this.leave(cx), "x")));
    if (this.section === "web") body.child(this.webSettings(t));
    else if (this.section === "quick") body.child(this.quick(t));
    else if (this.section === "usage") body.child(this.usage(t));
    else if (this.section === "guide") body.child(this.guideView(t));
    else {
      body.child(this.external(t));
    }
    return h_flex().id("powertools-settings").relative().w_full().h(Math.max(1, Math.min(620, viewport.height * 0.85 / zoom - 2))).min_h(0)
      .bg(t.popover).text_color(t.foreground).track_focus(this.handle)
      .key_context("LeaveForm").on_action("powertools-settings.leave-form", (_e, cx) => this.leave(cx))
      .on_key_down((e, cx) => {
        if (leaveKey(this, e, cx)) return;
        if (e.key === "escape") {
          cx.stop_propagation();
          if (this.reset) { this.reset = false; cx.notify(); }
          else this.leave(cx);
        }
      })
      .child(v_flex().relative().flex_none().w(compact ? 148 : 190).h_full().min_h(0).child(v_flex().id("nav").h_full().min_h(0)
        .overflow_y_scroll().child(nav)).child(scrollLane("nav")))
      .child(v_flex().relative().flex_1().min_w(0).h_full().min_h(0).child(v_flex().id("settings-body").flex_1().min_h(0)
        .overflow_y_scroll().track_scroll(this.bodyScroll).child(body)).child(scrollLane("settings-body")))
      .when(Boolean(this.error), el => el.child(h_flex().id("settings-error-toast").absolute().bottom(14).left(20).right(20).px(12).py(8).gap(10).items_center().rounded(9).bg(t.popover).border_1().border_color(t.ansi1).shadow_md()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
        .child(div().flex_1().min_w(0).text_size(12).text_color(t.ansi1).child(this.error))
        .child(button(t, "reload-apps", "Reload", cx => this.load(cx)))
        .child(div().id("settings-err-x").px(4).cursor_pointer().text_size(11).text_color(t.dim)
          .on_click((_e, cx) => { cx.stop_propagation(); this.error = ""; cx.notify(); }).child("✕"))))
      .when(Boolean(this.reset), el => el.child(div().id("settings-reset-modal").absolute().inset_0().flex().items_center().justify_center().bg("#00000038")
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.reset = false; cx.notify(); })
        .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
        .child(v_flex().id("settings-reset-card").w(360).p(16).gap(10).rounded(10).bg(t.popover).border_1().border_color(t.border).shadow_md()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
          .child(div().text_size(13.5).font_semibold().text_color(t.foreground).child("恢复默认外部应用配置？"))
          .child(div().text_size(12).text_color(t.muted).child("将恢复默认外部应用配置（默认启用 VS Code，关闭其他内置预设并移除自定义启动器）。"))
          .child(h_flex().pt(4).gap(8).justify_end()
            .child(button(t, "reset-cancel", "Cancel", cx => { this.reset = false; cx.notify(); }))
            .child(button(t, "reset-confirm", "Restore", cx => this.save(cx, { ...this.doc, apps: [...apps.defaultEnabledIds], disabledApps: [...apps.defaultDisabledIds] }), null, true))))))
      .when(Boolean(this.leaving), el => el.child(leaveQuestion(this, t, EN)));
  }
}
