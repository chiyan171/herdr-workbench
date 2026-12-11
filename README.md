# Herdr Workbench (`herdr-workbench`)

一套面向多项目与 AI Agent 协作的 **[Herdr Desktop](https://herdr.dev)** 扩展套件与一键恢复脚本：包含 **30 个** Mod、精简布局（`herdr-powertools`）、全格式文档预览（DocView v2）、原生 macOS `WKWebView` 120 FPS 内置网页查看器（`web-viewer`）、异步文档索引、Git + GitHub PR + GitLab MR 三合一工作台、统一会话管理、Prompt 库管理、单一持久会话定时任务、网页/HTML 标注、Agent 编排（Launch Profiles / Prompt Queue / Handoff / Worktree）与 Session Park 优雅退出恢复。

## 一键安装 / 换机恢复（macOS-first：支持 Apple Silicon 与 Intel；Linux 实验性支持）

```bash
# 新 Mac（自动通过 Homebrew 安装 node / ripgrep / poppler / imagemagick / gh / glab / terminal-browser / libreoffice / hopback）
curl -fsSL https://raw.githubusercontent.com/chiyan171/herdr-workbench/main/install.sh | bash -s -- --install-deps

# 依赖已装齐时，直接安装全部 30 个 Mod + 布局 + 非破坏式合并快捷键与设置
curl -fsSL https://raw.githubusercontent.com/chiyan171/herdr-workbench/main/install.sh | bash

# 可选：套用工作台浅色/缩放外观预设（默认绝不覆盖你原有的 appearance / zoom / font_size）
bash install.sh --apply-ui-preset

# 预演检查 / 能力体检 / 原子回滚 / 无损卸载（保留个人 data/）
bash install.sh --dry-run
bash install.sh --doctor
bash install.sh --rollback
bash install.sh --uninstall
```

安装后在 Herdr 内按 **`Cmd+Shift+L`** 选择 **`herdr-powertools`** 布局。脚本会自动：
- **无损分层合并**：保留你原有的 `settings.json` 外观偏好与 `keys.json` 自定义快捷键，仅补充工作台快捷键；
- **代际快照与原子回滚**：安装前自动保存代际快照到 `~/.config/herdr-app/data/herdr-recovery/generations/`，随时可 `--rollback` 逐字节还原；
- **内置浏览器自动探测与降级**：macOS 默认自动编译并启用原生 `WKWebView`（120 FPS ProMotion 硬件加速 + 内置网页标注）；不可用时自动降级 `terminal-browser`，再降级系统默认外部浏览器，零报错；
- **冷启动 Prompt 模板**：全新空白环境自动初始化 25 条精选「土豆姐」高频 Prompt 模板（已有本地 `prompts.json` 绝不覆盖）；
- **全量校验**：自动重启陈旧守护进程、运行 `herdr-app check`、属性测试与 `scripts/doctor.mjs` 能力体检。

## 支持的文档格式（44 种扩展名，6 大分类）

| 分类标签 | 支持扩展名 |
| :--- | :--- |
| **MD (Markdown)** | `.md`, `.markdown`, `.mdx` |
| **Office (Word / PPT)** | `.doc`, `.docx`, `.docm`, `.dot`, `.dotx`, `.rtf`, `.odt`, `.ppt`, `.pptx`, `.pptm`, `.pps`, `.ppsx`, `.odp`, `.hwp`, `.hwpx`, `.hml` |
| **表格 (Excel / CSV)** | `.xls`, `.xlsx`, `.xlsm`, `.xlsb`, `.ods`, `.csv`, `.tsv` |
| **HTML 网页** | `.html`, `.htm` |
| **PDF** | `.pdf` |
| **图片** | `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`, `.bmp`, `.ico`, `.icns`, `.heic`, `.heif`, `.avif`, `.tif`, `.tiff` |

## 30 个 Mod 清单

| 套件 | 数量 | 协议 | Mod 列表 |
| :--- | :---: | :---: | :--- |
| **Power Tools（增强版）** | 19 | Apache-2.0 | `file-explorer`、`file-editor`、`git-panel`、`tabs-names`、`pane-names`、`go-to-file`、`editor-links`、`project-search`、`git-diff`、`spaces-sidebar`、`mark-agents-unread`、`side-names`、`back-and-forward`、`agent-usage`、`quick-actions`、`hide-names`、`toast-names`、`powertools-settings`、`new-menu` |
| **DocView（自研）** | 2 | Apache-2.0 | `docview`、`docview-slots` |
| **Hopback** | 2 | MIT | `hopback`、`hopback-continue` |
| **Session / Prompt / Scheduler / Browser / Orchestrator（自研）** | 7 | Apache-2.0 | `session-park`、`session-manager`、`prompt-manager`、`scheduler`、`browser-annotator`、`web-viewer`、`agent-orchestrator` |

## 核心快捷键

| 场景 | 快捷键 | 功能 |
| :--- | :--- | :--- |
| **退出与恢复** | `Cmd+Q` / `Cmd+Alt+Q` / `Ctrl+Cmd+R` | 优雅停靠本地 Agent / 留守后台 / 原位一键恢复 |
| **工作台标签** | `Ctrl+Cmd+G` / `Ctrl+Cmd+S` / `Ctrl+Cmd+K` / `Ctrl+Cmd+T` / `Ctrl+Cmd+B` | 独立顶层 Git / 会话 / Prompt 库 / 定时任务 / 网页标注标签 |
| **侧栏面板** | `Cmd+Shift+G` / `Cmd+Shift+S` / `Cmd+Shift+K` / `Cmd+Shift+T` / `Cmd+Shift+B` | 右侧 Git / 会话 / Prompt 库 / 定时任务 / 网页标注面板 |
| **会话检索** | `Cmd+Shift+R` / `Cmd+Shift+.` | Hopback 全文搜索 / 秒续当前目录最新会话 |
| **文件与搜索** | `Cmd+O` / `Cmd+Shift+F` | Go to File / 全项目搜索替换（`F4` / `Shift+F4`） |
| **编辑器** | `Cmd+S` / `Cmd+Shift+V` / `Cmd+\` | 保存 / Markdown 预览 / 左右分栏 |
| **导航与工具** | `Cmd+Shift+Left/Right` / `Cmd+Shift+H` / `Cmd+Shift+U` / `Alt+Q` | 历史前后退 / 隐私脱敏 / Agent 用量 / Quick Actions |

## 外部依赖（详见 [`manifest.json`](./manifest.json)）

| 工具 | 级别 | 用途 |
| :--- | :---: | :--- |
| **`node` (>= 22.5)** | 必需 | 渲染/索引/定时/标注守护进程与内置 `node:sqlite` |
| **`ripgrep` (`rg`)** | 推荐 | Docs 索引、Go to File、Project Search |
| **`terminal-browser`** | 可选 | 内置浏览器降级兜底（macOS 默认使用原生 `WKWebView`；缺失自动降级系统默认浏览器） |
| **`libreoffice` (`soffice`)** + **`poppler` (`pdftoppm`)** | 推荐 | Office / PDF 高清直出预览 |
| **`gh` / `glab`** | 推荐 | GitHub PR / GitLab MR 工作台 |
| **`sips` / `imagemagick`** | 可选 | `heic / avif / ico / tiff` 转码预览 |
| **`hopback` (`hb`)** | 可选 | 跨 Agent 会话搜索与恢复兜底 |

## 校验与日常维护

所有架构约束、跨 Mod 共享助手字节一致性、GPUI 布局/性能规则与隐私红线均由 CI 机械强校验（`.github/workflows/ci.yml`）：

```bash
node scripts/check-privacy.mjs          # 隐私/密钥扫描门禁
node scripts/lint-invariants.mjs        # 静态不变量与性能门禁
node --test tests/*.property.test.mjs   # 全部性质、模糊与契约测试
bash scripts/sync-from-local.sh         # 从 ~/.config/herdr-app 脱敏回同步
```

## 开源协议

基于 **Apache License 2.0** 开源，详见 [`LICENSE`](./LICENSE) 与 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。
