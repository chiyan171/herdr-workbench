# Herdr Workbench (`herdr-workbench`)

一套面向多项目与 AI Agent 协作的 **[Herdr Desktop](https://herdr.dev)** 扩展套件与一键恢复脚本：包含 **29 个** Mod、精简布局（`herdr-powertools`）、全格式文档预览（DocView v2）、异步文档索引、Git + GitHub PR + GitLab MR 三合一工作台、统一会话管理、Prompt 库管理、单一持久会话定时任务、网页/HTML 标注、Agent 编排（Launch Profiles / Prompt Queue / Handoff / Worktree）与 Session Park 优雅退出恢复。

## 一键安装 / 换机恢复

```bash
# 新电脑（自动通过 Homebrew 安装 node / ripgrep / poppler / imagemagick / libreoffice / hopback）
curl -fsSL https://raw.githubusercontent.com/chiyan171/herdr-workbench/main/install.sh | bash -s -- --install-deps

# 依赖已装齐时，直接安装全部 29 个 Mod + 布局 + 快捷键 + 设置
curl -fsSL https://raw.githubusercontent.com/chiyan171/herdr-workbench/main/install.sh | bash

# 预演检查（不修改任何文件）
curl -fsSL https://raw.githubusercontent.com/chiyan171/herdr-workbench/main/install.sh | bash -s -- --dry-run
```

安装后在 Herdr 内按 **`Cmd+Shift+L`** 选择 **`herdr-powertools`** 布局。脚本会自动备份原有配置到 `~/.config/herdr-app/data/herdr-recovery/pre-install-<timestamp>/`，注入本机 `node` 路径，并运行 `herdr-app check` 与测试校验。

## 支持的文档格式（44 种扩展名，6 大分类）

| 分类标签 | 支持扩展名 |
| :--- | :--- |
| **MD (Markdown)** | `.md`, `.markdown`, `.mdx` |
| **Office (Word / PPT)** | `.doc`, `.docx`, `.docm`, `.dot`, `.dotx`, `.rtf`, `.odt`, `.ppt`, `.pptx`, `.pptm`, `.pps`, `.ppsx`, `.odp`, `.hwp`, `.hwpx`, `.hml` |
| **表格 (Excel / CSV)** | `.xls`, `.xlsx`, `.xlsm`, `.xlsb`, `.ods`, `.csv`, `.tsv` |
| **HTML 网页** | `.html`, `.htm` |
| **PDF** | `.pdf` |
| **图片** | `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`, `.bmp`, `.ico`, `.icns`, `.heic`, `.heif`, `.avif`, `.tif`, `.tiff` |

## 29 个 Mod 清单

| 套件 | 数量 | 协议 | Mod 列表 |
| :--- | :---: | :---: | :--- |
| **Power Tools（增强版）** | 19 | Apache-2.0 | `file-explorer`、`file-editor`、`git-panel`、`tabs-names`、`pane-names`、`go-to-file`、`editor-links`、`project-search`、`git-diff`、`spaces-sidebar`、`mark-agents-unread`、`side-names`、`back-and-forward`、`agent-usage`、`quick-actions`、`hide-names`、`toast-names`、`powertools-settings`、`new-menu` |
| **DocView（自研）** | 2 | Apache-2.0 | `docview`、`docview-slots` |
| **Hopback** | 2 | MIT | `hopback`、`hopback-continue` |
| **Session / Prompt / Scheduler / Browser / Orchestrator（自研）** | 6 | Apache-2.0 | `session-park`、`session-manager`、`prompt-manager`、`scheduler`、`browser-annotator`、`agent-orchestrator` |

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

## 外部依赖

| 工具 | 级别 | 用途 |
| :--- | :---: | :--- |
| **`node` (>= 20)** | 必需 | 渲染/索引/定时/标注守护进程与测试套件 |
| **`ripgrep` (`rg`)** | 推荐 | Docs 索引、Go to File、Project Search |
| **`libreoffice` (`soffice`)** + **`poppler` (`pdftoppm`)** | 推荐 | Office / PDF 高清直出预览 |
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
