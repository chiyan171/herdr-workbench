# Herdr Workbench (`herdr-workbench`)

An all-in-one, performance-engineered extension suite and one-command installer for **[Herdr Desktop](https://herdr.dev)** (built on `herdr-powertools`, `herdr-hopback`, plus original `docview`, `session-park`, 100x Docs indexer, and Git tree/ref management).

一套开箱即用的 **Herdr Desktop 全栈扩展与深度优化合集**：涵盖 24 个扩展/自研 Mod、精简布局、快捷键与 7 套 62 项性质测试。任何新 Mac 装完原生 Herdr 后，**一行命令即可完整恢复到位**。

---

## One-Command Install / 一键换机恢复

```bash
# 新电脑（自动通过 Homebrew 安装 node / ripgrep / poppler / imagemagick / libreoffice / hopback）
curl -fsSL https://raw.githubusercontent.com/chiyan171/herdr-workbench/main/install.sh | bash -s -- --install-deps

# 若依赖已安装，仅恢复扩展与配置
curl -fsSL https://raw.githubusercontent.com/chiyan171/herdr-workbench/main/install.sh | bash

# 预演检查（不修改任何文件）
curl -fsSL https://raw.githubusercontent.com/chiyan171/herdr-workbench/main/install.sh | bash -s -- --dry-run
```

安装完成后，在 Herdr 内按 `Cmd+Shift+L` 选择 **`herdr-powertools`** 布局即可生效。脚本会自动在 `~/.config/herdr-app/data/herdr-recovery/pre-install-<timestamp>/` 留存安装前备份。

---

## Key Enhancements / 核心改造亮点

| 模块 | 能力与优化 | 核心文件 |
| :--- | :--- | :--- |
| **Files → Docs 100x 缓存** | 6 分类（MD / Office / 表格 / HTML / PDF / 图片）+ `★ 收藏` + `最近` + 右键收藏；离线程 `doc-index.mjs`（`rg + stat` 预排 v2 JSON 缓存）、`Int32Array` 零排序、SWR 刷新（15s 冷却 / 120s TTL）、300ms 空闲预热与 `globalThis` 内存缓存，根治同步 `cx.notify()` 导致的 `No files` 卡死 | `overlay/mods/file-explorer/{doc-index.mjs,docs.js,main.js,menu.js}` |
| **DocView v2 常驻守护直出** | `doc/docx/rtf/pptx/xlsx/csv/pdf/hwp/hwpx/hml` 与非常规图片（`sips`/`magick` 内容寻址 PNG 缓存）直出最终高清渲染，彻底消除草稿占位文本闪烁；常驻 `docview-daemon.mjs`（随机 token 鉴权、内存 `ooxml.mjs` + Sheet 1–8 预解析、温热 `soffice` IPC + 锁冲突隔离回退、Poppler 2160px + 页 2 预取、Priority 0 用户抢占、20 分钟空闲退出） | `overlay/mods/docview/*`, `overlay/mods/docview-slots/*` |
| **HTML 预览与 MD 规范化** | `file-editor` 独立顶层文件标签、本地 `html-daemon.mjs` 实时预览守护与 `markdown-normalize.js` 幂等表格/CJK 规范化 | `overlay/mods/file-editor/{html-daemon.mjs,preview-core.js,preview.js,markdown-normalize.js}` |
| **顶栏精简 + 独立标签页** | 隐藏右上角冗余 `Editor` 按钮（释放 `+75px` 标签栏宽度）；`Git` 与文件点击均以每 Space 单例独立顶层标签页打开，`O(P)` `indexPanesByTab` 索引 | `overlay/mods/tabs-names/{tab-tools.js,main.js}` |
| **Git 树状视图 + 全量 Ref 管理** | Changes 支持 `树状 \| 平铺` 切换（默认树状、单子目录路径压缩、一键展开/收起、目录悬停 Stage/Unstage）；顶栏 `+分支` / `+Tag` / `贮藏(N)`、命名 Stash 弹窗与 `Graph \| 分支·标签·贮藏` 行内操作 | `overlay/mods/git-panel/{tree.js,naming.js,main.js}` |
| **Session Park 优雅退出恢复** | 0px 常驻：2s 自动同步 Agent 标题（保护手动 F2 命名）；`Cmd+Q` 原生 `setsid` 脱离进程组逐键护壳停靠本地 Agent、保留全部 Spaces/Tabs/zsh；`Cmd+Alt+Q` 保留后台给手机端；`Ctrl+Cmd+R` 原位恢复 | `overlay/mods/session-park/{main.js,park.mjs}` |
| **界面与布局精简** | 从 `herdr-powertools.json` 移除右下角 `spotify-status`（及 `options.spotify_mini`，停止后台 `osascript` 轮询）与侧边栏左上角 `usage-side` 占位区（`Spaces` 顶格展示，`Cmd+Shift+U` 保留完整 `Agent Usage` 弹窗） | `overlay/layouts/herdr-powertools.json` |

---

## Included Mods (24)

- **Power Tools (19, Apache-2.0, customized)**: `agent-usage`, `back-and-forward`, `editor-links`, `file-editor`, `file-explorer`, `git-diff`, `git-panel`, `go-to-file`, `hide-names`, `mark-agents-unread`, `pane-names`, `powertools-settings`, `project-search`, `quick-actions`, `side-names`, `spaces-sidebar`, `spotify-mini`, `tabs-names`, `toast-names`
- **DocView (2, original)**: `docview`, `docview-slots`
- **Hopback (2, MIT)**: `hopback`, `hopback-continue`
- **Session Park (1, original)**: `session-park`

---

## Development, Testing & Maintenance / 后续扩展维护

```bash
# 1. 运行全部 7 套 62 项性质测试
node --test tests/*.property.test.mjs

# 2. 运行强制隐私与密钥扫描门禁（CI 同步执行）
node scripts/check-privacy.mjs

# 3. 本机 ~/.config/herdr-app 改完后，自动脱敏同步回仓库并跑全量校验
bash scripts/sync-from-local.sh
```

### Property Test Suites (62 Tests)
- `tests/docview.property.test.mjs` (20) — OOXML/CSV/PPTX/images/daemon auth, preemption & warm render
- `tests/file-explorer-docs.property.test.mjs` (9) — 6-category classification, `Int32Array` zero-sort, SWR cooldown & `doc-index.mjs`
- `tests/html-preview.property.test.mjs` (10) — HTML preview daemon auth, concurrency & path safety
- `tests/html-live-browser.property.test.mjs` (5) — Live HTML browser routing & tab claiming
- `tests/markdown-normalize.property.test.mjs` (6) — Fenced code preservation & idempotent GFM table normalization
- `tests/tab-tools.property.test.mjs` (7) — Per-space singleton tool tabs & `O(P)` pane indexing
- `tests/git-tree.property.test.mjs` (6) — Change tree compaction & one-click expand/collapse (`collectDirKeys`)

---

## Credits & License

Licensed under the **Apache License 2.0** (see [`LICENSE`](./LICENSE)).
Upstream attributions and embedded MIT licenses are documented in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
