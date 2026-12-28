# Herdr Workbench

在 Herdr Desktop 中一站式完成**项目文档与网页预览、跨 Agent 会话管理、Prompt 模板化、定时自动化、Git 差异审查与 Worktree 多 Agent 编排**。安装器将 31 个 Mod 与 `herdr-powertools` 布局无损装入现有桌面应用，现已全面支持 **macOS (Apple Silicon / Intel)** 与 **Windows 11 x64** 双端原生体验。

[安装](#安装) · [模块图文导览](#模块图文导览) · [双端默认快捷键](#双端默认快捷键) · [升级与恢复](#升级与恢复) · [变更日志](CHANGELOG.md) · [版本下载](https://github.com/chiyan171/herdr-workbench/releases) · [三平台 CI](https://github.com/chiyan171/herdr-workbench/actions/workflows/ci.yml)

![Herdr Workbench Windows 11 实机总览：左侧栏顶部常驻会话/Prompt/定时导航与 Spaces 工作区树，中间终端与右侧 Files 文件面板协同，右上角极简双图标与 Windows Fluent 窗控](docs/images/01-workbench-overview.png)

*本文全部实机截图均采自 Windows 11 真实运行环境（虚构公开示例仓库 `atlas-workbench` / `nova-cli`，无任何个人或私有数据）。实际界面随系统主题、缩放与已安装工具自适应。*

---

## 安装

先安装并打开一次 [Herdr Desktop](https://herdr.dev/download/)，确认已准备 **Node.js `>= 22.5`（推荐 24 LTS）** 与 **Git**。安装前请保存正在编辑的文件；如需先审阅或固定版本，请从 [Releases](https://github.com/chiyan171/herdr-workbench/releases) 下载对应版本的 Source code，解压后在项目根目录运行本地命令。

### Windows 11 x86_64（正式完整支持）

无需安装 `sh.exe` 或 `bash.exe` 即可完整运行全部 31 个 Mod 与本地工作区（零 `sh` 文件树/检索/Git/Diff、原生 PowerShell 调度、Chrome/Edge HTML 画面预览、Fluent 窗控与原生快捷键自动映射）。可选安装便携版 `ripgrep`、`poppler`、`LibreOffice`、`gh` 以解锁 PDF/Office 高清逐页渲染与 PR 面板。

```powershell
& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/chiyan171/herdr-workbench/main/install.ps1')))
```

本地源码目录安装 / 升级 / 回滚 / 卸载（默认策略下使用 `-ExecutionPolicy Bypass`）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

重启 Herdr 后执行 `herdr-app.exe do layout.switch --name herdr-powertools` 切换至 **Power Tools**；`Ctrl+Shift+L` 用于确认当前布局已锁定。

### macOS

全新 Mac 只需先装好两样：[Herdr Desktop](https://herdr.dev/download/)（安装后打开一次）和 [Homebrew](https://brew.sh)。下面这条命令会自动补齐其余依赖（Node.js、ripgrep、Poppler、LibreOffice、`gh`、`glab` 等；没有 Chrome、Chromium、Brave 或 Edge 时还会安装 Chrome）。它会先列出缺少的前置软件；没有 Homebrew 时直接退出，不改动任何文件。已有依赖时去掉 `-s -- --install-deps`：

```bash
curl -fsSL https://raw.githubusercontent.com/chiyan171/herdr-workbench/main/install.sh | bash -s -- --install-deps
```

装完重启 Herdr，会自动使用 **Power Tools**（`herdr-powertools`）布局。PR / MR 面板需要再执行 `gh auth login` / `glab auth login`。可在源码目录执行 `bash install.sh --doctor` 检查本机工具链就绪状态。

### 平台支持矩阵

| 能力 | macOS | Windows 11 x64 | Linux（实验） |
| :--- | :--- | :--- | :--- |
| **安装 / 升级 / 回滚 / 卸载** | Bash (`install.sh`)，原子快照 | PowerShell 5.1/7 (`install.ps1`)，原子快照 | Bash (`install.sh`) |
| **导航与窗口外观** | Codex 风格侧栏全局导航 + 纯图标右上角 | 同左 + 原生 Fluent 分隔线与红悬停窗控 | 同左 |
| **文档与 HTML 预览** | DocView（Poppler + LibreOffice）、原生 `WKWebView`（可操作的网页） | DocView（Poppler + LibreOffice 提速模式 + 内置 OOXML）、Chrome/Edge 后台生成整页画面 | 依赖 Poppler / LibreOffice |
| **文件树、搜索、快速跳转** | `rg` + 原生脚本 | `rg` + 零 `sh` Node 引擎（支持中文路径、大小写重命名与回收站） | `rg` + POSIX 脚本 |
| **会话、Prompt、定时调度** | Node.js + LaunchAgent | Node.js + 原生 PowerShell 调度 + `[::1]` 双栈防端口耗尽 | Node.js |
| **Git、Diff、Worktree、SSH** | 完整支持 + 跨平台 SSH `--stdin` 流式传输 | 零 `sh` 本地 Git/Diff + 跨平台 SSH 目标环境自动判定 | 基础支持 |

---

## 模块图文导览

```mermaid
flowchart LR
  A["Files & DocView\n阅读需求与文档"] --> B["会话管理\n恢复或续接上下文"]
  B --> C["Prompt 模板库\n填空参数一键发送"]
  C --> D["Git & Diff\n逐行审查与提交"]
  D --> E["定时任务 & Orchestrator\n自动化巡检与多 Agent 编排"]
  E --> B
```

### 1. 全局工作台与 Codex 风格侧栏导航（Sidebar & Titlebar）

- **全局入口常驻左侧栏**：`会话 | Prompt | 定时` 固定在 `Spaces` 上方，随侧栏宽度无缝切换 **展开三等分胶囊 / 紧凑纯图标 / 44px 极窄轨条** 三态；隐藏侧栏时自动回退到右上角，永不丢失入口。
- **Space 就是会话目录（三级树形层级与批量管理）**：每个 Space 下列出它的全部会话，已打开的在前，未打开的变灰；多机器场景按「设备/分组 → Space → 会话」呈现三级树形层级。点 Space 行折叠或展开会话列表（0 会话空 Space 直接切换），点行尾跳转图标切换 Space 且不改变折叠态。点已打开的会话跳到标签页，点未打开的恢复或新开标签页；点 `×` 或右键 `关闭会话` 会优雅退出 Agent 并经 Space-Guard 安全关闭窗格/标签（关闭 Space 最后一个标签时自动补位 shell，永不误删 Space）；右键可 `彻底删除会话…`（二次确认后永久清除本机/SSH 记录）。`Spaces` 顶部支持批量多选模式（含 `⌘/Ctrl+Click`、`Shift+Click` 区间与展开组全选），一键批量启动、关闭或永久删除。子代理和定时任务不显示；同一文件夹里分不清归属的旧会话收在 `未归类会话`，恢复时选一个 Space 即可归位。
- **远端共享主机专属 Session 隔离与 Agents 静音屏蔽**：远端主机右键提供 `专属 Session 隔离…`，可切换独立 `herdr-core --session <name>` 守护进程（或切回共享 `default`）并随迁置顶/分组/焦点；支持按主机或远端会话静音屏蔽，屏蔽项不触发未读/Done 提醒，仅在有屏蔽项时于 `Agents` 标题显示 `已屏蔽 N` 恢复入口。
- **Agents 分组保位与 SSH Host 芯片**：`Grouped by space` 与 `Grouped by space · Priority` 按 Agent 最近启动时间排序并持久化，完成或已读后不再立刻掉队。Agents、Files、Git 统一使用按主机确定性着色的 SSH Host 芯片，离线自动降暗。
- **右上角极简双图标**：仅保留当前工作区高频检查器（`Files | Git`），右侧栏宽度与展开状态跨 Space/标签切换持久化，释放大面积标题栏拖拽区；Windows 11 配原生 1px 竖分隔线与 Fluent 最小化/最大化/红悬停关闭按钮。
- **左键右侧栏、右键宽屏**：侧栏全局导航左键开关右侧抽屉面板，右键直达宽屏工作台标签，单帧响应不闪烁。

![全局工作台：左侧全局导航与 Spaces 树、中间终端、右侧 Files 抽屉与 Windows Fluent 标题栏](docs/images/01-workbench-overview.png)

---

### 2. Files 统一文件树与 DocView 多格式预览（`file-explorer` / `file-editor` / `docview`）

- **43 种格式即点即看**：覆盖 PDF、Word/PPT、Excel/CSV、Markdown、HTML 与多格式图片，Docs 标签页自动按类型聚合项目文档。
- **进入此目录与手动刷新**：本地与 SSH 任意子目录均可通过行尾 `进入 ›`、双击、右键 `进入此目录` 或 `⌘↓`（Windows/Linux `Ctrl+↓`）临时置顶为目录树根；`⌘↑` / `↑` 返回上级，`重置` 回到 Space 根目录。工具栏提供手动 `↻` 刷新，远端文件读取启用 SWR 缓存与条件树同步，SSH 大文件（>8 MB）完整流式传输。
- **零 `sh` 原生加速**：Windows 11 下文件浏览、中文路径检索、大小写重命名与回收站恢复全程原生 Node 执行；PDF 与 Office 由 Poppler + LibreOffice 后台高 DPI 渲染并缓存复开，底部 **`Ask agent`** 可写一句问题，选一个运行中的 Agent 来解读文档。

![Files 与 DocView：高 DPI PDF 页面渲染、顶部快捷定位/外部打开工具栏与底部 Ask agent 按钮](docs/images/02-files-docview.png)

---

### 3. HTML 预览、内置浏览器与网页标注（`file-editor` / `web-viewer` / `browser-annotator`）

- **所见即所得网页预览与离线 Mermaid**：macOS 用原生 `WKWebView` 打开可以操作的网页，支持登录弹窗、下载、页内查找、手机/平板宽度和深浅色，本地网页保存后自动刷新。Windows 与 Linux 由 Chrome/Edge 在后台生成整页画面，文件改动后自动更新；画面里不能点击或输入，需要操作时用 `Open HTML in Browser`。Markdown 内置离线 Mermaid 打包引擎，自动渲染明暗主题 2x 缓存图，支持源码切换与放大灯箱预览。
- **可视化标注闭环**：配合 Browser Annotator 直接在页面框选问题区域、批注说明并生成结构化修复 Prompt 发给对应 Agent 终端；标注仅投递至运行中的 Agent，网页无法直接向普通 shell 注入命令。
- **Agent 操作网页（仅 macOS）**：Agent 要先在标签页里得到你的允许，才能读取、截图、点击和填写。你一动手它就停下，按「交给 Agent」才继续；密码、验证码和网址里的密钥不会给它。
- **Space 的端口**：右键 Space 可看到其中程序监听的端口，点一下即可打开；SSH 机器上的端口自动建隧道。

![HTML 预览：Windows 11 上由 Chrome/Edge 生成的 HTML 架构概览页画面](docs/images/03-html-preview.png)

---

### 4. 跨 Agent 会话管理（`session-manager` / `hopback`）

- **统一索引全部 Agent 历史**：自动聚合 Claude Code、Codex、OpenCode、Antigravity、Pi 的本机与 SSH 会话，支持按当前项目或全部会话筛选、全文关键词检索、置顶与重命名，并支持复制会话引用、定位与 Session ID。
- **一键恢复、原地重启与热常驻守护**：右侧即时预览对话内容与元数据，支持将任意历史会话恢复到现有 Space 或新建独立 Space；热常驻 Session 守护进程加速重启与关闭，实时检测他处已运行的 Claude 会话防止双开，挂起释放资源前列出影响并二次确认。

![会话管理：左侧按 CLI 与项目筛选、中间置顶与时间线列表、右侧对话内容预览与指定 Space 一键恢复](docs/images/04-sessions.png)

---

### 5. Prompt 模板库（`prompt-manager`）

- **结构化复用工程提示词**：内置场景分类、常用置顶、高频标签过滤与 25 条开箱模板，所有数据纯本地 JSON 持久化并支持无损 Markdown / JSON 双向导入导出。
- **智能 `{{变量}}` 填空与双语变体**：自动提取正文中的 `{{module}}`、`{{platform}}` 等占位符生成填空表单，支持中英变体一键切换、复制或直接 **`⚡ 填入终端`** 发送。

![Prompt 模板库：左侧场景分类与常用统计、中间模板卡片、右侧智能占位符填空表单与双语变体预览](docs/images/05-prompts.png)

---

### 6. 定时任务调度（`scheduler`）

- **灵活调度策略**：支持工作日双时段、多时刻、固定间隔、一次性定时与标准 5 段 Cron；支持前置条件检查（precheck）、防并发重叠（skip/queue）与漏跑宽限窗口。
- **双端原生后台执行**：Windows 11 原生驱动 PowerShell 与各类 Agent CLI，macOS 支持 LaunchAgent 开机常驻；右侧实时查看下 3 次触发时间、手动立即运行与历史执行结果日志。
- **如实记录结果**：区分成功、失败、超时、等你确认、权限被拒与中断，出问题会通知你；新任务默认不跳过权限确认。

![定时任务：多任务列表、调度规则详情、下次触发预告、立即运行操作条与通过执行日志](docs/images/06-scheduler.png)

---

### 7. Git 变更审查与语法高亮 Diff（`git-panel` / `git-diff`）

- **零 `sh` 本地工作区审查**：左侧展示提交图谱与分支，右侧展示已暂存 / 未暂存变更与 AI 提交说明生成，支持逐文件与逐代码块（Hunk）暂存或撤销；支持仓库级提交信息持久化、手动 `↻` 刷新，以及 merge / rebase / cherry-pick 冲突在面板内收尾。
- **语法高亮差异对比与 Forge 账号预设**：内置 Unified 与 Side-by-Side 两种视图，支持行内词级高亮、自动换行、快捷键 `J/K` 切文件与审阅标记，集成 GitHub PR（`gh`）与 GitLab MR（`glab`）命名账号预设、缓存复用及 HTTPS/SSH 本地仓库同步；账号可以固定到某个仓库或所有者。支持页内查找和忽略空白改动。
- **逐行评审 PR / MR**：查看真实差异和讨论，评论先存草稿，再作为一次评审提交；可标记已看文件、只看上次之后的新提交、让 AI 代写标题和描述、检查通过后自动合并、重跑失败的检查，也可以盯着一个 PR，有变化时通知 Agent。
- **每轮改动**：按轮次查看 Agent 改了哪些文件，并可撤回其中一轮，你之后的改动会保留，撤回后还能恢复。需要 Git 2.40 及以上，内容最多保留约 8 天。

![Git 面板与 Diff 对比：左侧提交历史图谱与分支、中间变更文件列表、右侧语法高亮红绿行级差异视图](docs/images/07-git-diff.png)

---

### 8. `+` 新建菜单与 Agent 编排器（`workbench-new-menu` / `agent-orchestrator`）

- **去重且防覆写的 `+` 菜单**：`workbench-new-menu` 不与 Herdr 内置 `new-menu` 冲突（冷重启/升级永不丢失），完整复用 Herdr 原生 `Start an agent`（按本机/SSH 自动探测与 `1–9` 快捷键），补充 `打开网页 / URL…` 与 `New worktree (+ Agent)…`，弹窗高度精确贴合内容零留白。
- **多 Agent 编排三件套**：
  - **隔离 Worktree Space**：输入分支名或 PR/MR 编号一键创建独立 Worktree 并自动拉起指定 Agent，关闭或移除前列出会永久丢失的内容（未提交改动、`.env` 等被 Git 忽略的文件、不在任何分支上的提交），并检查锁与未合并分支。
  - **1-RTT Handoff、Prompt Queue 与一键 Compact**：一键采集终端上下文与 Git 摘要交接给已有或新开 Agent；终端忙碌或含未发送草稿时指令自动安全排队且不拼入草稿。窗格标题栏提供 Agent 专属 `Compact` 图标与右键预设菜单（macOS `⌘⌥K` / Windows `Alt+Shift+C`），按 Agent CLI 解析 `/compact` 或 `/compress`，忙碌自动插队至队首，严禁向普通 shell 发送。
  - **Agent Launch Profiles**：通过命令面板（`Ctrl+Shift+P` / `Cmd+Shift+P` → `Agent Launch Profiles`）管理自定义模型、CLI 参数与环境变量预设，自动按本机与远端 SSH 平台切换 PowerShell / POSIX 环境变量注入。
  - **并行与额度**：同一任务可交给 2 到 4 个 Agent，各用独立 Worktree 并对比结果；队列里的指令可以等 Claude 或 Codex 额度恢复后再发送。
  - **Agent 指南（默认关闭）**：开启后，Claude Code、Codex 和 OpenCode 会用 Herdr 找别的 Agent 帮忙、打开网页和文件、建定时任务。

![+ 新建菜单：无重复 Agent 入口、包含打开网页与 New worktree (+ Agent) 入口，弹窗紧贴内容](docs/images/08-new-menu.png)

| 新建隔离 Worktree Space（自动拉起自定义 Profile） | Agent Launch Profiles（命令面板统一管理预设） |
| :---: | :---: |
| ![新建隔离 Worktree Space 弹窗：支持分支/PR/MR 来源、完整可滚动 Profile 列表与默认项置顶](docs/images/09-worktree-agent.png) | ![Agent Launch Profiles 弹窗：管理模型参数与环境变量预设，支持一键启动、设默认、编辑与删除](docs/images/10-launch-profiles.png) |

---

## 双端默认快捷键

| 场景 | macOS | Windows 11 | 功能 |
| :--- | :--- | :--- | :--- |
| **布局锁定提示** | `Cmd+Shift+L` | `Ctrl+Shift+L` | 提示 `herdr-powertools` 布局已锁定（切换请用 `herdr-app do layout.switch --name herdr-powertools`） |
| **命令面板** | `Cmd+Shift+P` | `Ctrl+Shift+P` | 打开命令面板（含 `Agent Launch Profiles`） |
| **工作台宽屏标签** | `Ctrl+Cmd+G/S/K/T/B` | `Ctrl+Alt+G/S/K/T/B` | 独立宽屏 Git / 会话 / Prompt / 定时 / 网页 |
| **右侧抽屉面板** | `Cmd+Shift+G/S/K/T/B` | `Ctrl+Shift+G/S` · `Alt+Shift+K/T/B` | 开关右侧 Git / 会话 / Prompt / 定时 / 网页面板 |
| **会话极速检索** | `Cmd+Shift+R` / `Cmd+Shift+.` | `Ctrl+Shift+R` / `Ctrl+Shift+.` | Hopback 全文搜索 / 秒续当前目录最新会话 |
| **文件与全局搜索** | `Cmd+O` / `Cmd+Shift+F` | `Ctrl+O` / `Ctrl+Shift+F` | Go to File / 全项目搜索替换（`F4` / `Shift+F4`） |
| **编辑器操作** | `Cmd+S` / `Cmd+Shift+V` / `Cmd+\` | `Ctrl+S` / `Ctrl+Shift+V` / `Ctrl+\` | 保存 / 预览切换 / 左右分栏 |
| **Agent 一键压缩** | `Cmd+Alt+K` | `Alt+Shift+C` | 一键压缩当前 Agent 上下文（忙碌自动队首排队） |
| **导航与实用工具** | `Cmd+Shift+←/→` · `Cmd+Shift+H/U` · `Alt+Q` | `Ctrl+Alt+←/→` · `Ctrl+Shift+H/U` · `Alt+Q` | 历史前后退 / 隐私脱敏 / Agent 用量 / Quick Actions |

---

## 升级与恢复

重新执行安装命令即可无损升级，安装器会自动合并设置与快捷键（保留个人外观与自定义键位）并生成恢复快照。以下命令在源码目录执行，若使用自定义目录请始终传入相同的 `--target` 或 `-Target`：

| 操作 | macOS / Linux (`Bash`) | Windows 11 (`PowerShell`) |
| :--- | :--- | :--- |
| 查看安装计划 | `bash install.sh --dry-run` | `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -DryRun` |
| 安装或升级 | `bash install.sh` | `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1` |
| 安装并开启 Agent 指南 | `bash install.sh --agent-guide` | `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -AgentGuide` |
| 回滚至上次安装前 | `bash install.sh --rollback` | `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Rollback` |
| 卸载（保留个人数据） | `bash install.sh --uninstall` | `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall` |

**数据边界**：账号、SSH 连接与模型凭据均由使用者在本机独立配置；AI 提交生成会将变更上下文发送给所选 CLI，请确认仓库合规。本地守护进程仅监听回环地址并采用随机 Bearer Token 鉴权。

---

## 支持的文档格式（43 种扩展名，6 大分类）

| 分类标签 | 支持扩展名 |
| :--- | :--- |
| **MD (Markdown)** | `.md`, `.markdown`, `.mdx` |
| **Office (Word / PPT)** | `.doc`, `.docx`, `.docm`, `.dot`, `.dotx`, `.rtf`, `.odt`, `.ppt`, `.pptx`, `.pptm`, `.pps`, `.ppsx`, `.odp`, `.hwp`, `.hwpx`, `.hml` |
| **表格 (Excel / CSV)** | `.xls`, `.xlsx`, `.xlsm`, `.xlsb`, `.ods`, `.csv`, `.tsv` |
| **HTML 网页** | `.html`, `.htm` |
| **PDF** | `.pdf` |
| **图片** | `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`, `.bmp`, `.ico`, `.icns`, `.heic`, `.heif`, `.avif`, `.tif`, `.tiff` |

## 31 个 Mod 清单

| 套件 | 数量 | 协议 | Mod 列表 |
| :--- | :---: | :---: | :--- |
| **Power Tools（增强版）** | 21 | Apache-2.0 | `file-explorer`、`file-editor`、`git-panel`、`tabs-names`、`pane-names`、`go-to-file`、`editor-links`、`project-search`、`git-diff`、`spaces-sidebar`、`mark-agents-unread`、`side-names`、`back-and-forward`、`agent-usage`、`quick-actions`、`hide-names`、`toast-names`、`powertools-settings`、`workbench-new-menu`、`machine-add-isolated`、`menu-names` |
| **DocView（自研）** | 2 | Apache-2.0 | `docview`、`docview-slots` |
| **Hopback** | 2 | MIT | `hopback`、`hopback-continue` |
| **Session / Prompt / Scheduler / Browser / Orchestrator（自研）** | 6 | Apache-2.0 | `session-manager`、`prompt-manager`、`scheduler`、`browser-annotator`、`web-viewer`、`agent-orchestrator` |

## 外部依赖（详见 [`manifest.json`](./manifest.json)）

| 工具 | 级别 | 用途 |
| :--- | :---: | :--- |
| **`node` (>= 22.5)** | 必需 | 渲染 / 索引 / 定时 / 标注守护进程与内置 `node:sqlite` |
| **`herdr-app`** | 必需 | Herdr Desktop CLI 与 Mod 校验 |
| **`ripgrep` (`rg`)** | 推荐 | Docs 索引、Go to File、Project Search |
| **`libreoffice` (`soffice`)** + **`poppler` (`pdftoppm`)** | 推荐 | Office / PDF 高清逐页预览（DocView） |
| **`gh` / `glab`** | 推荐 | GitHub PR / GitLab MR 工作台 |
| **`terminal-browser`** | 推荐 | 内置浏览器降级兜底（macOS 默认 `WKWebView`，Windows 默认 Chrome/Edge 画面，缺失自动降级系统浏览器） |
| **`sips` / `imagemagick`** | 可选 | `heic / avif / ico / tiff` 转码预览 |
| **`hopback` (`hb`)** | 可选 | 跨 Agent 会话搜索与恢复兜底 |

## 校验与日常维护

所有架构约束、Mod 命名防冲突（`LINT-MOD-2`）、资产完整性（`LINT-ASSET-1`）、跨 Mod 共享助手字节一致性（`LINT-SSOT-1`）、性能门禁与隐私红线均由 CI 机械强校验（`.github/workflows/ci.yml`）：

```bash
node scripts/check-privacy.mjs                    # 隐私 / 密钥扫描门禁
node scripts/lint-invariants.mjs                  # 静态不变量、防冲突与性能门禁
node --test --test-concurrency=4 tests/*.test.mjs # 全部属性、模糊与契约测试
bash install.sh --doctor                          # 本机依赖与运行状态体检
```

## 开源协议

基于 **Apache License 2.0** 开源，详见 [`LICENSE`](./LICENSE) 与 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。
