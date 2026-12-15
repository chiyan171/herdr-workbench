# Herdr Workbench

在 Herdr Desktop 里查看项目文档、恢复 Agent 会话、管理 Prompt、安排任务和审查代码。安装器将 29 个 Mod 和 `herdr-powertools` 布局装进已有的桌面应用。

[安装](#安装) · [五个工作区](#五个工作区) · [升级与恢复](#升级与恢复) · [版本下载](https://github.com/chiyan171/herdr-workbench/releases) · [三平台测试](https://github.com/chiyan171/herdr-workbench/actions/workflows/ci.yml)

![工作台示意图，左侧选择项目和 Agent，中间阅读发布说明，右侧查看 Git 差异](docs/workbench.svg)

*界面示意图使用虚构的 Atlas 项目和示例数据。实际界面随平台、布局和已安装工具变化。*

## 安装

先安装并打开一次 [Herdr Desktop](https://herdr.dev/download/)。保存正在编辑的文件。准备 Node.js 24 LTS 和 Git。以下在线命令会执行公开仓库 `main` 的安装脚本。要审阅或固定版本，请下载 Release 的 Source code，解压后在项目根目录运行本地命令。

### macOS

已安装 Homebrew 的新机器可自动安装依赖，包含 LibreOffice、Poppler、ripgrep 和 Git 平台工具。已有依赖时去掉 `-s -- --install-deps`。

```bash
curl -fsSL https://raw.githubusercontent.com/chiyan171/herdr-workbench/main/install.sh | bash -s -- --install-deps
```

按 `Cmd+Shift+L`，选择 **Power Tools**（`herdr-powertools`）。首次使用 Office 预览需要初始化转换器。可在本地源码目录运行 `bash install.sh --doctor` 查看缺少的工具。

### Windows 11 x86_64

在 PowerShell 5.1 或 7 中确认 `node.exe --version`（Node.js `>=22.5`）和 `git --version` 可用。无需配置 `sh.exe` 或 `bash.exe` 即可完整使用全部本地工作区；安装便携版 `ripgrep`、`poppler`、`gh` 可进一步获得 PDF 逐页渲染、极速检索与 PR 面板。

```powershell
& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/chiyan171/herdr-workbench/main/install.ps1')))
```

本地源码目录安装 / 升级 / 回滚 / 卸载（默认策略下使用 `-ExecutionPolicy Bypass`）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

重启 Herdr 后按 `Ctrl+Shift+L` 或运行 `herdr-app do layout.switch --name herdr-powertools` 切换至 **Power Tools**。快捷键自动映射为 Windows 原生 `Ctrl+...` / `Alt+...`（如 `Ctrl+O` 跳转文件、`Ctrl+Shift+F` 全局搜索、`Ctrl+Shift+G` Git 面板、`Ctrl+Shift+P` 命令面板）。

| 能力 | macOS | Windows 11 x64 | Linux |
|---|---|---|---|
| 安装、升级、回滚、卸载 | Bash (`install.sh`) | PowerShell 5.1/7 (`install.ps1`) | Bash，实验支持 |
| 本地 PDF、Office、HTML | DocView、WKWebView | DocView（Poppler + 内置 OOXML）、Chrome/Edge CDP 实时预览 | 依赖 Poppler 等本地工具 |
| 文件树、搜索、快速跳转 | `rg` + 原生脚本 | `rg` + 零 `sh` Node 引擎（支持中文路径与大小写重命名） | `rg` + POSIX 脚本 |
| 会话、Prompt、定时服务 | Node.js + LaunchAgent | Node.js（支持原生 PowerShell 任务与 `::1` 双栈防端口耗尽） | Node.js |
| Git、Diff、Web 标注 | 完整支持 | 零 `sh` 本地 Git/Diff、Browser Annotator（远端 SSH 复用远端 POSIX） | 部分功能依赖桌面环境 |

Windows 11 真机已完成 29/29 Mod 加载校验、`install.ps1` 全生命周期、中文路径、全格式 DocView（PDF/PPTX/DOCX/XLSX/CSV/PNG/SVG）、Chrome/Edge HTML 实时预览、本地 Git 面板、PowerShell 定时任务与四大守护进程单例稳定性验收。Linux 请先安装 Node.js、Bash、rsync、ripgrep 和 poppler-utils，再从源码运行 `bash install.sh`。

## 五个工作区

| 入口 | 第一次可以这样使用 | 需要准备 |
|---|---|---|
| Files | 选择项目，打开 Docs，筛选 PDF 或演示文稿。用 Search 定位相关源码。 | SSH 项目先在 Herdr 连接远程机器 |
| 会话 | 按项目筛选，搜索任务标题，选中历史记录继续工作。运行中和置顶会话优先显示。 | 对应 Agent CLI 和本机历史 |
| Prompt | 从 25 条初始模板中选一条，填写变量，检查文本后发送。可导出 Markdown 或 JSON。 | 空库首次加载才初始化模板 |
| 定时 | 先创建一次性检查，核对运行记录，再配置工作日和执行时段。 | 可运行的 Agent、工作目录和在线的调度服务 |
| Git | 在仓库中选择变更，逐文件检查差异，生成并校对提交说明。 | PR / MR 分别需要已登录的 `gh` / `glab` |

```mermaid
flowchart LR
  A[Files 阅读需求] --> B[会话 恢复项目上下文]
  B --> C[Prompt 填写评审范围]
  C --> D[Git 核对改动]
  D --> E[定时 安排回归检查]
  E --> B
```

**数据边界**　安装器合并快捷键和设置，保留已有外观偏好。账号、SSH 连接和模型凭据由使用者在自己的机器配置。AI 提交生成会将变更上下文交给选择的 CLI，使用前确认仓库允许该模型处理相关代码。展示或反馈问题时，用虚构项目替换会话、路径和仓库信息，检查终端正文和截图边角。

## 升级与恢复

重新执行安装命令可升级。运行前保存工作，安装器会建立恢复快照。下表命令在解压后的源码目录执行，每次选一项。自定义安装目录请在每次操作时传相同的 `--target` 或 `-Target`。

| 操作 | Bash | PowerShell |
|---|---|---|
| 查看安装计划 | `bash install.sh --dry-run` | `./install.ps1 -DryRun` |
| 安装或升级 | `bash install.sh` | `./install.ps1` |
| 恢复至上一次安装前 | `bash install.sh --rollback` | `./install.ps1 -Rollback` |
| 卸载并保留个人数据 | `bash install.sh --uninstall` | `./install.ps1 -Uninstall` |

恢复后重启 Herdr。若找不到布局，核对 `HERDR_APP_HOME` 与安装器输出的目标目录。若找不到 Agent，先在同一环境确认该 CLI 能独立启动。预览耗时取决于文件大小、缓存、转换器和 SSH 链路。实测样例见[性能记录](FILES-DECISIONS.md)。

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
| **Power Tools（增强版）** | 19 | Apache-2.0 | `file-explorer`、`file-editor`、`git-panel`、`tabs-names`、`pane-names`、`go-to-file`、`editor-links`、`project-search`、`git-diff`、`spaces-sidebar`、`mark-agents-unread`、`side-names`、`back-and-forward`、`agent-usage`、`quick-actions`、`hide-names`、`toast-names`、`powertools-settings`、`workbench-new-menu` |
| **DocView（自研）** | 2 | Apache-2.0 | `docview`、`docview-slots` |
| **Hopback** | 2 | MIT | `hopback`、`hopback-continue` |
| **Session / Prompt / Scheduler / Browser / Orchestrator（自研）** | 6 | Apache-2.0 | `session-manager`、`prompt-manager`、`scheduler`、`browser-annotator`、`web-viewer`、`agent-orchestrator` |

## macOS 默认快捷键

| 场景 | 快捷键 | 功能 |
| :--- | :--- | :--- |
| **退出与挂起** | `Cmd+Q` / 会话管理 `⏸ 挂起 / ▶ 恢复` | Herdr 默认关闭窗口保后台常驻 / 按需一键挂起释放 Agent 并跨重启原样恢复 |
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
node --test --test-concurrency=4 tests/*.test.mjs   # 全部性质、模糊与契约测试
bash scripts/sync-from-local.sh         # 从 ~/.config/herdr-app 脱敏回同步
```

## 开源协议

基于 **Apache License 2.0** 开源，详见 [`LICENSE`](./LICENSE) 与 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。
