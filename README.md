# Herdr Workbench (`herdr-workbench`)

> **All-in-One Herdr Desktop Extension Suite & One-Command Installer**
> 一套开箱即用、面向高频多项目与 AI Agent 协作的 **[Herdr Desktop](https://herdr.dev)** 全栈增强扩展包：涵盖 **26 个扩展/自研 Mod**、精简布局、全格式文档直出预览、异步文档索引、独立顶层文件/Git/会话/定时/网页标注标签页、Orca 风格统一会话管理、Claude 风格单一持久会话定时任务、JetBrains + GitHub PR + GitLab MR 三合一 Git 工作台、网页/HTML 元素与截图标注修复、Session Park 优雅退出恢复以及 **17 套自动化性质与契约测试**。
>
> 任何新 Mac 装完原生 Herdr 后，**一行命令即可 100% 恢复到位**。

---

## 一键安装 / 换机恢复（One-Command Install）

```bash
# 1. 新电脑推荐（自动通过 Homebrew 安装 node / ripgrep / poppler / imagemagick / libreoffice / hopback）
curl -fsSL https://raw.githubusercontent.com/chiyan171/herdr-workbench/main/install.sh | bash -s -- --install-deps

# 2. 依赖已装齐时，仅安装/恢复全部 26 个 Mod + 布局 + 快捷键 + 设置
curl -fsSL https://raw.githubusercontent.com/chiyan171/herdr-workbench/main/install.sh | bash

# 3. 预演检查（仅校验环境与清单，不修改任何文件）
curl -fsSL https://raw.githubusercontent.com/chiyan171/herdr-workbench/main/install.sh | bash -s -- --dry-run
```

安装完成后，在 Herdr 内按 **`Cmd+Shift+L`** 选择 **`herdr-powertools`** 布局即可生效。

**安装脚本内置保障**：
- 自动把原有 `layouts/herdr-powertools.json`、`keys.json`、`settings.json` 备份到 `~/.config/herdr-app/data/herdr-recovery/pre-install-<timestamp>/`。
- 自动赋予后台守护与工具脚本可执行权限（`park.mjs`、`docview-daemon.mjs`、`doc-index.mjs`、`html-daemon.mjs`）。
- 自动探测本机 `node` 路径（兼容 Homebrew、nvm 等自定义安装路径）并注入 `session-park`。
- 安装后自动对核心 Mod 运行 `herdr-app check`、跑完全部性质与契约测试并输出 `herdr-app status`（支持 `--skip-tests`、`--target <dir>` 参数）。

---

## 支持的完整能力详解（Capabilities）

### 1. `Files → Docs` 文档管理视图（100x 异步缓存架构）
在右侧 Files 面板内原生提供 `Files | Docs` 双视图切换，专门解决多格式文档查找慢、切视图卡顿、阻塞文件树的问题：

- **6 大文档自动分类（覆盖 44 种常见扩展名）**：
  | 分类标签 | 支持扩展名 |
  | :--- | :--- |
  | **MD (Markdown)** | `.md`, `.markdown`, `.mdx` |
  | **Office (Word / PPT)** | `.doc`, `.docx`, `.docm`, `.dot`, `.dotx`, `.rtf`, `.odt`, `.ppt`, `.pptx`, `.pptm`, `.pps`, `.ppsx`, `.odp`, `.hwp`, `.hwpx`, `.hml` |
  | **表格 (Excel / CSV)** | `.xls`, `.xlsx`, `.xlsm`, `.xlsb`, `.ods`, `.csv`, `.tsv` |
  | **HTML 网页** | `.html`, `.htm` |
  | **PDF** | `.pdf` |
  | **图片** | `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`, `.bmp`, `.ico`, `.icns`, `.heic`, `.heif`, `.avif`, `.tif`, `.tiff` |
- **完整文档管理功能**：
  - **收藏夹（`★ 收藏`）**：支持文件右键「收藏文档 / 取消收藏」，最多 200 条持久化。
  - **最近文档（`最近`）**：自动记录最近打开文档与时间，支持无记录时的最近修改兜底列表。
  - **多维排序与瞬时搜索**：支持按 `修改时间 / 文件名 / 文件大小` 正倒序切换 + 60ms 防抖关键词过滤，自动忽略 `.git`、`node_modules`、`.venv`、`dist`、`build` 等构建目录及 `~$` Office 临时锁文件。
- **100x 异步性能与零阻塞设计**：
  - **离线程索引器（`doc-index.mjs`）**：由 Node/V8 子进程执行 `rg + stat`，原子落盘 v2 预排序 JSON 缓存（预存 `mtime / name / size` 索引与各分类 `counts`）。
  - **零排序切换**：视图切换使用 `Int32Array` 行规划（`buildDocRowPlan`）与 `O(fav+recent)` 计数，万级文档切换分类/排序 `< 8ms`。
  - **SWR 缓存策略**：`globalThis` 内存级 `treeCache` + `docsCache` + 磁盘 JSON 缓存；15s dirty 防抖冷却、120s TTL 后台静默刷新、300ms 空闲预热；严格异步调度彻底根治同步 `cx.notify()` 引起的 `No files` 卡死。

---

### 2. `DocView v2` 全格式文档直出渲染引擎（零草稿闪烁）
告别「先闪一屏潦草占位文字、再慢半拍出真实内容」的割裂体验，点击任意文档直接呈现最终高清渲染结果：

- **常驻本地渲染守护（`docview-daemon.mjs`）**：
  - 仅监听 `127.0.0.1` + 每次启动生成随机 `x-docview-token` 鉴权，空闲 20 分钟自动退出释放内存。
  - **Priority 0 用户抢占**：前台打开文档请求自动抢占后台 `/prewarm` 低优预热队列。
  - **常驻预热 `soffice` IPC + 锁冲突隔离回退**：避免每次冷启 LibreOffice；并发锁冲突时自动切入独立临时 Profile 绝不 500 报错。
  - **Poppler 2160px 高清页直出 + 页 2 后台预取**：首屏即清晰成图，翻页零等待。
  - **内存态 OOXML 表格解析（`ooxml.mjs`）**：支持多 Sheet 切换 + 后台预解析 Sheet 1–8，支持合并单元格、公式提示、中文列宽对齐、UTF-8 BOM / UTF-16LE / 多行引号 CSV/TSV 自动分隔符识别。
- **按格式的渲染链路路由**：
  | 文档类型 | 扩展名 | 渲染引擎与缓存策略 |
  | :--- | :--- | :--- |
  | **现代电子表格** | `xlsx`, `xlsm` | 内存态 OOXML 解析 + 原生 `SheetView` 表格控件（支持多 Sheet 预解析与快速切换） |
  | **分隔文本表格** | `csv`, `tsv` | 自动编码与分隔符探测 + 原生 `SheetView`，同时支持切换源码编辑 |
  | **Word / PPT / 旧版表格 / 韩文文档 / PDF** | `doc`, `docx`, `docm`, `dot`, `dotx`, `rtf`, `odt`, `ppt`, `pptx`, `pptm`, `pps`, `ppsx`, `odp`, `xls`, `xlsb`, `ods`, `hwp`, `hwpx`, `hml`, `pdf` | 常驻 `docview-daemon.mjs`（温热 `soffice` → PDF → Poppler 2160px PNG 页直出 + 页 2 预取 + 内容寻址磁盘缓存） |
  | **原生直出图片** | `png`, `jpg`, `jpeg`, `gif`, `webp`, `bmp`, `svg` | 原生解码与尺寸自适应缩放（SVG 兼容单引号 `viewBox`） |
  | **自动转码图片** | `ico`, `icns`, `heic`, `heif`, `avif`, `tif`, `tiff` | macOS `sips` / ImageMagick `magick` 自动转内容寻址 PNG 缓存直出 |
- **全入口统一路由**：`file-explorer`、`go-to-file`、`editor-links`、`git-panel` 共享同一份 `DOCVIEW_EXT`，无论从哪点击文档都走一致的渲染体验。

---

### 3. `File Editor` 嵌入式编辑器、HTML 实时预览与 Markdown 规范化
- **独立顶层文件标签页**：点击代码、Markdown 或 HTML 文件直接在顶层新标签页打开，支持多标签与分栏对比（`Cmd+\`）。
- **HTML 实时预览守护（`html-daemon.mjs`）**：支持本地 HTML 实时快照预览、ticket 鉴权与源码/预览一键切换（`html / htm / csv / tsv / svg` 均支持源码编辑）。
- **Markdown 渲染规范化（`markdown-normalize.js`）**：幂等修复 GFM 表格粘连、空单元格、单元格内 `<br>` 与 CJK 混排格式，同时严格保护 ```` ``` ```` / `~~~` 围栏代码块不被改写。
- **完整编辑快捷键**：保存（`Cmd+S`）、查找替换（`Cmd+F` / `Cmd+Alt+F`）、Markdown 实时预览（`Cmd+Shift+V`）、加粗/斜体/代码/链接快捷插入、行上下移动与 Git 改动跳转（`Alt+F3`）。

---

### 4. 顶栏精简与独立顶层标签页（`Tabs Bar` & 工作区导航）
- **隐藏右上角冗余 `Editor` 按钮**：释放 `+75px` 顶部标签栏宽度，避免侧栏面板与标签页心智冲突。
- **统一顶层标签页模型**：点击 `Files` 中的任意文档或点击右上角 `Git` 按钮，均以**独立顶层标签页**打开。
- **每 Space 单例防重入**：`tabs-names/tab-tools.js` 保证每个工作区最多存在一个独立 `Git` 标签页，拦截快速双击重复创建；再次点击自动跳回上一个工作标签页；采用 `O(P)` `indexPanesByTab` 索引与内存 `savedPanels` 缓存，500 窗格布局查询 `< 2ms`。
- **完整导航生态**：
  - `Spaces Sidebar`：侧栏单层可折叠工作区文件夹、拖拽排序、彩色徽标与异常 Git 分支提示。
  - `Back & Forward`：Slack 式 Space / Tab 浏览历史前进后退（`Cmd+Shift+Left / Right`）。
  - `Go to File`（`Cmd+O`）：基于 `ripgrep` 的瞬时文件名与 `file:line` 行号跳转。
  - `Project Search`（`Cmd+Shift+F`）：全项目正则检索与批量替换（遵守 `.gitignore`，`F4 / Shift+F4` 跳命中）。
  - `Editor Links`：`Cmd+点击` 终端输出中的文件路径直接在编辑/预览标签中打开。

---

### 5. 增强版 `Git Panel` + `Git Diff`（树状目录与全量分支/Tag/贮藏管理）
- **Changes 树状 / 平铺双视图（`tree.js`）**：
  - 默认以**项目文件夹树状结构**展示改动，支持一键切换 `树状 | 平铺`。
  - **单子目录路径压缩**（例如 `src/components/ui` 折叠为单层节点，减少无意义展开层级）。
  - **一键展开 / 一键收起**（`collectDirKeys`），支持目录行悬停批量 `Stage / Unstage` 整个目录。
- **完整分支 / Tags / 贮藏管理（`naming.js` & `main.js`）**：
  - 顶栏直达 **`+分支`**、**`+Tag`**、**`贮藏(N)`**（支持自定义命名 Stash 弹窗）。
  - 支持 **`Graph | 分支·标签·贮藏`** 双视图切换，行内直接执行 `切换 / 推送 / 应用 / 弹出 / 删除` 操作。
- **独立标签页可见性修复**：`shows()` 在 standalone 模式下按当前激活标签判定，消除侧栏折叠时的白屏。
- **AI 一键生成 Commit 说明（`write.js`）**：按需携带 Diff 与历史风格调用本机 `claude` / `codex` CLI 生成提交信息（默认零后台调用）。
- **文件级并排差异（`Git Diff`）**：联动查看工作区暂存/未暂存、单 Commit、双提交 Compare、分支对比与 Stash Diff。

---

### 6. `Session Park` + `Hopback`（优雅退出停靠与跨 Agent 会话续接）
- **0px 隐形常驻 `Session Park`**：
  - **自动标题同步**：每 2 秒将有意义的 Agent 动态标题同步到未手动命名的标签页，过滤 spinner / 路径 / 裸 ID，严格保护手动 `F2` 重命名。
  - **`Cmd+Q` 优雅停靠省内存**：通过 Node 原生 `setsid(2)` 脱离进程组，双阶段确认（8s 轮询 + 1.8s 复核，免疫布局切换与热重载）后，逐键护壳把本地有壳 Agent（`agy`、`claude`、`codex`、`opencode`、`pi`、`gemini`）退回 `zsh`，**完整保留全部 Spaces、Tabs、标签名与工作目录**（绝不误关 `zsh` 标签，跳过远程 SSH 终端）。
  - **双源捕获恢复指令**：结合 `hc read` 屏显正则与 `hb`（Hopback）索引兜底，原子落盘 `byPane / byTerminal / byTab` 三重索引。
  - **`Cmd+Alt+Q` 留守模式**：仅关闭桌面 GUI 窗口，保留后台 `herdr-core` 中的 Agent 供手机端 Herdr 续连。
  - **`Ctrl+Cmd+R` 原位一键恢复**：重开 Herdr 后聚焦任意标签按快捷键即在原 `zsh` 窗格续连会话，无记录自动打开 Hopback 兜底。
- **`Hopback` 跨 Agent 历史检索**：
  - `Cmd+Shift+R`：全文检索 Claude / Codex / Antigravity / OpenCode / Pi 历史会话，支持 `agent:` / `dir:` / `date:` 过滤与 `Ctrl+O` 置顶/重命名/Fork。
  - `Cmd+Shift+.`：无弹窗秒速续接当前焦点目录最新一次 Agent 会话。

---

### 7. 界面精简与效率工具
- **清爽无冗余布局（`herdr-powertools.json`）**：
  - 移除右下角 `spotify-status` 按钮与 `options.spotify_mini`（消除无 Spotify 时的空弹窗并彻底停止后台 `osascript` 轮询）。
  - 移除侧边栏左上角 `usage-side` 占位区（让 `Spaces` 直接顶格展示；原 `Agent Usage` 详细 Token/费用/热力图弹窗完整保留，随时按 **`Cmd+Shift+U`** 打开）。
- **内置实用工具**：
  - `Quick Actions`（`Alt+Q`）：状态栏一键脚本器与常用构建/巡检命令管理。
  - `Hide Names`（`Cmd+Shift+H`）：录屏/演示一键脱敏（自动替换工作区、机器名、分支与通知内容，重启自动恢复）。
  - `Power Tools Settings`：统一配置外部打开应用、脚本目录与采集选项。

---

## 包含的 26 个扩展与自研 Mod 清单

| 套件 | 数量 | 协议 | Mod 列表 |
| :--- | :---: | :---: | :--- |
| **Power Tools（深度改造版）** | 18 | Apache-2.0 | `file-explorer`（+Docs 100x）、`file-editor`（+HTML守护/MD规范/标注入口）、`git-panel`（+JetBrains 分支树/GitHub PR/GitLab MR 三合一/AI提交生成）、`tabs-names`（+独立标签/隐藏Editor/会话/定时/网页入口）、`go-to-file`、`editor-links`、`project-search`、`git-diff`、`spaces-sidebar`、`mark-agents-unread`、`side-names`、`pane-names`、`back-and-forward`、`agent-usage`、`quick-actions`、`hide-names`、`toast-names`、`powertools-settings`（+Session Park 开关） |
| **DocView（自研）** | 2 | Apache-2.0 | `docview`（常驻渲染守护 + OOXML + 表格/图片/PDF 直出）、`docview-slots`（跨 Mod 路由桥接） |
| **Hopback** | 2 | MIT | `hopback`（跨 Agent 会话搜索）、`hopback-continue`（目录最新会话一键续接） |
| **Session, Scheduler & Browser（自研）** | 4 | Apache-2.0 | `session-park`（0px 标题同步 + `Cmd+Q` 停车开关 + `Ctrl+Cmd+R` 原位恢复）、`session-manager`（Orca 风格统一会话管理面板 + 宽屏双栏工作台）、`scheduler`（Claude 风格单一持久会话定时任务 + 非连续多时段/多时刻/Cron + macOS LaunchAgent 后台自启）、`browser-annotator`（实时网页/HTML 元素点选、画布截图标注与一键提交 Agent 修复） |

---

## 核心快捷键速查

| 场景 | 快捷键 | 功能说明 |
| :--- | :--- | :--- |
| **退出与恢复** | `Cmd+Q` | 优雅停掉全部本地有壳 Agent，保留 Spaces/Tabs/标题/zsh 并保存恢复指令 |
| **留守后台** | `Cmd+Alt+Q` | 仅关闭桌面窗口，后台 Agent 继续运行（适合手机端续连） |
| **原位恢复** | `Ctrl+Cmd+R` | 在当前焦点 `zsh` 窗格一键恢复停靠的 Agent 会话 |
| **历史会话** | `Cmd+Shift+S` / `Ctrl+Cmd+S` / `Cmd+Shift+R` / `Cmd+Shift+.` | 打开右侧 Orca 风格会话面板 / 宽屏双栏会话标签 / Hopback 弹窗 / 秒速续接当前目录最新会话 |
| **定时任务** | `Cmd+Shift+T` / `Ctrl+Cmd+T` | 打开右侧定时任务面板 / 宽屏双栏定时任务工作台（单一持久会话 + 非连续时段 + LaunchAgent） |
| **网页标注** | `Cmd+Shift+B` / `Ctrl+Cmd+B` | 打开网页 / HTML 标注面板 / 宽屏工作台（元素点选 + 截图标注 + 一键提交 Agent 修复） |
| **Git 工作台** | `Ctrl+Cmd+G` | 打开 / 切换当前工作区独立顶层 `Git` 标签页 |
| **文件与搜索** | `Cmd+O` / `Cmd+Shift+F` | Go to File 文件名直达 / 全项目正则搜索替换（`F4` / `Shift+F4` 跳命中） |
| **编辑器** | `Cmd+S` / `Cmd+Shift+V` / `Cmd+\` | 保存 / 切换 Markdown 预览 / 编辑器左右分栏 |
| **导航与隐私** | `Cmd+Shift+Left / Right` / `Cmd+Shift+H` | 浏览历史后退前进 / 一键隐私脱敏（Hide Names） |
| **用量与布局** | `Cmd+Shift+U` / `Cmd+Shift+L` / `Alt+Q` | 打开 Agent Usage 仪表盘 / 切换布局 / 打开 Quick Actions |

---

## 外部依赖与对应解锁能力

运行 `install.sh --install-deps` 会自动通过 Homebrew 安装全部推荐依赖；缺少某项可选依赖时仅影响对应单项能力，其余功能正常降级运行：

| 依赖工具 | 是否必需 | 解锁能力 |
| :--- | :---: | :--- |
| **`node` (>= 20)** | 必需 | `docview-daemon.mjs`、`doc-index.mjs`、`html-daemon.mjs`、`session-park/park.mjs` 与全部性质/契约测试 |
| **`ripgrep` (`rg`)** | 推荐 | `Files → Docs` 极速文档索引、`Go to File`、`Project Search` |
| **`libreoffice` (`soffice`)** | 推荐 | Word / PPT / RTF / ODT / 旧版 Excel / HWP 转 PDF 高保真直出 |
| **`poppler` (`pdftoppm`)** | 推荐 | PDF / Office 页面 2160px 高清 PNG 渲染与第 2 页预取 |
| **`sips` (macOS 内置) / `imagemagick`** | 可选 | `heic / heif / avif / ico / icns / tif / tiff` 非常规图片自动转码预览 |
| **`hopback` (`hb`)** | 可选 | `Cmd+Shift+R` 跨 Agent 会话搜索、`Cmd+Shift+.` 续接与 Session Park 双源捕获兜底 |

---

## 质量保障、隐私门禁与日常维护

本仓库内置 **17 套性质与契约测试**与**强制隐私/密钥扫描门禁**（每次 Push / PR 均由 GitHub Actions CI 自动验证）：

```bash
# 运行全部性质与契约测试
node --test tests/*.property.test.mjs

# 运行隐私与密钥扫描门禁（拦截本机路径、用户名、内网 IP 与各类 Token）
node scripts/check-privacy.mjs

# 在本机 ~/.config/herdr-app 调试完新功能后，自动脱敏同步回本仓库并跑全量校验
bash scripts/sync-from-local.sh
```

| 测试套件 | 覆盖的不变量与核心逻辑 |
| :--- | :--- |
| `tests/docview.property.test.mjs` | OOXML / CSV / PPTX 解析、路径安全、并发去重、`soffice` 锁回退、真实 `docview-daemon.mjs` 鉴权与热渲染 |
| `tests/file-explorer-docs.property.test.mjs` | 6 分类归类、`Int32Array` 零排序等价性、收藏/最近计数、SWR 冷却与 `doc-index.mjs` 原子缓存 |
| `tests/html-preview.property.test.mjs` | `html-daemon.mjs` 鉴权、并发快照渲染、路径隔离与缓存目录安全 |
| `tests/html-live-browser.property.test.mjs` | HTML 实时浏览器路由、参数安全与标签页认领 |
| `tests/markdown-normalize.property.test.mjs` | 围栏代码块零改写、GFM 表格/CJK 规范化幂等性 |
| `tests/tab-tools.property.test.mjs` | 每 Space 单例工具标签、防双击重复、`O(P)` 窗格索引（500 窗格 `< 2ms`） |
| `tests/git-tree.property.test.mjs` | Changes 树状构建、单子目录路径压缩与 `collectDirKeys` 一键展开/收起 |
| `tests/session-park.property.test.mjs` | 标题净化、护壳安全不变量（绝不向裸 Shell 发 `ctrl+d`）、OSC/CSI 恢复指令提取、Hopback 防碰撞与 PID 锁回收 |
| `tests/git-refs.property.test.mjs` | `nameError` 与真实 `git check-ref-format` 差分预言机校验、`parseStatus`/`parseLog`/`parseRefs` 往返不变量 |
| `tests/invariants-counterexamples.property.test.mjs` | 全部 16 项隐式不变量反例回归（`buildDocRowPlan` 并列次序、`walkFallback` 过滤、ZIP 炸弹上限、守护进程 400/500 不误杀与热缓存） |
| `tests/git-refs-tree.property.test.mjs` | JetBrains 风格分支前缀树折叠、搜索自动展开、2,000 refs 性能与提交历史 BFS 过滤 |
| `tests/session-manager.property.test.mjs` | Orca 风格统一会话管理：目录边界匹配、Shell 包装恢复命令、运行中终端识别与 2,000 会话性能 |
| `tests/scheduler.property.test.mjs` | 定时任务引擎与守护进程：非连续时段/多时刻/间隔/一次性/Cron 计算、5 大 CLI 单一持久会话命令、守护鉴权/预检/重叠防重入与原子落盘 |
| `tests/git-forge.property.test.mjs` | GitHub PR / GitLab MR 引擎：多平台与多级子组 Remote 解析、PR/MR 归一化、角色/状态过滤、Agent Review/CI Prompt 与 `write.js` AI 提交回归门禁 |
| `tests/browser-annotator.property.test.mjs` | 网页/HTML 标注引擎与守护进程：URL/本地路径归一化、标注修复 Prompt、真实 `annotator-daemon.mjs` 鉴权/PNG 落盘裁剪/历史记录与兜底工作台 |
| `tests/gpui-layout-invariants.property.test.mjs` | GPUI 布局与渲染不变量门禁：双栏 `items_stretch()` + `.h_full()`、`v_virtual_list` `absolute().inset_0()` 确定高度容器、`overflow_y_scroll()` `.id()` 与安全 `tint()` 颜色拼接 |
| `tests/repo-contracts.property.test.mjs` | CI 契约门禁：26 Mod 语法与隔离校验、10 组共享助手字节一致性、扩展名单一真源、`keys.json` 与 `README.md` 零漂移 |

---

## 开源协议与致谢（License & Credits）

- 本仓库基于 **Apache License 2.0** 开源，详见 [`LICENSE`](./LICENSE)。
- 全部上游项目归属、修改声明与内嵌 MIT 组件版权详见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)（致谢 `stefanoginella/herdr-powertools`、`avgvi/herdr-hopback`、`PostHog`、`Material Extensions` 与 `Douglas Cunha`）。
