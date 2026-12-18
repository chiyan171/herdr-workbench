# Herdr 本机验收记录 · 2026-12-13

基线 main c333d93。以 1 秒内看见有效内容为目标。计时来自 DocView 协议和 WebKit 导航，窗口操作独立验收。只在本机安装。

## 决策

- 两个 agy 均 READY。竞品分析已有答复，开发历史显示全量通过后继续 Round 35 审计，后来 PM2 在 27.97 ms 超出 15 ms 门槛，复跑中断。当前复现 20.30 ms。单词检索在无索引时直接匹配，多词检索继续构建索引，测试核对排序和命中。保留门槛，以通过验收结束本轮。
- 桌面子进程 PATH 下 Codex 启动返回 127。发现和执行共同补入 NVM 固定版本目录，保留已有路径优先级。安装版最小 PATH 返回 codex-cli 0.177.4。测试使用字面提示词，未外发仓库 diff。
- PPTX 先给 Quick Look 首张图，再交给完整渲染。修正内嵌编辑器提前结束预览。Docs 索引与目录读取重叠，已有索引也启动预热。远程 HTML 预取至多两个相对样式或脚本。本地 Web 复用前检查文件身份和时间，覆盖原子替换场景。

## 测量

- 本地转换器已启动时，33.4 MB、60 页 PPTX 首张从 5960 ms 降至 207–217 ms，完整转换 5.1–5.77 秒。40.6 MB PDF 首张 76–84 ms。新配置首次转换小 PPTX 用时 7.77 秒。
- 实际 SSH 串行请求，依次为首个可用结果和随后 10 次重开 P95，单位 ms。PDF 2889 / 3.2，PPTX 3210 / 4.1，PPT 2203 / 7.4，DOCX 2192 / 3.4，XLSX 1319 / 5.3，PNG 558 / 1.9，CSV 457 / 5.8。24 页 PPTX 完整转换含传输 3704 ms。远端冷读仍受传输和渲染启动影响。
- 两台 SSH 主机的 HTML 加 CSS 数据请求冷读合计 1109 和 1525 ms，预热后均约 5 ms。WebKit 新进程启动 1304 ms，首次导航 549 ms，热进程本地 HTML 中位 111 ms，回环 HTTP 120 ms，热标签切换约 2 ms。
- Herdr 真窗确认 SSH PDF 翻至第 3 页、切回本地 PPTX 保留第 2 页，原生 WebView 快照确认 SSH HTML 加载蓝色标题与按钮。恢复原标签，应用错误为空。

## 复核

`node scripts/bench-doc-open.mjs <files>` 用隔离缓存测量，可通过 HERDR_BENCH_ON 指定已连接机器及对应绝对路径。`node scripts/bench-web-open.mjs` 复核 WebKit 加载及交互。最终全量 423/423，原生冒烟 5/5，安装健康检查 16/16。跨主机时延、任意公网网页和全部格式的首次打开仍无统一秒开保证。

## 2026-12-17 · Spaces 树与 Agent 列表交互

### 决策

- **子 Agent 折叠与长列表收敛**：每个 space 的 Agent 子行可独立折叠，状态存 shared `spaces-sidebar.agentFold`；默认有 `blocked/done/working` 的 space 展开、纯 idle 折叠；单组默认最多显示 5 行，超出提供 `Show N more` / `Show less`。折叠只影响展示，space 头像计数与紧急徽标仍按全部 Agent 统计。
- **父子选中分层**：点击子 Agent 后父 space 不再使用同色 selected 底色；子行保留主选中，父行降为 `raised` 轻提示，消除“两行同时高亮”的误解。
- **全局一键展开/折叠**：Spaces 标题右侧新增按钮，同时控制全部文件夹与 space 内 Agent 组；折叠全部重置 `showAll`，展开全部展开文件夹并显示所有 Agent。原有按文件夹的折叠数据与拖拽模型不变。
- **平台标识**：布局树内 Agent 子行显示 `program.icon`（tinted 用单色 svg，图片图标用 image），缺图回退程序首字母；行 tooltip 带平台名。
- **Space 行新建入口**：space 行悬停显示 `+`，复用 `workbench-new-menu` 并通过 `props.space` 指定目标 space；`workbench-new-menu` 的 Agent / URL / worktree 入口均使用该目标 space，而不是退回到当前 active space。
- **Agents 默认视图**：保留原有 `priority` / `grouped` / `space-priority` 三种排序不变，新增并默认 `Active · Priority`（仅 `blocked > done > working`，隐藏 idle）。本机验收时 shared 里已是 `priority` 且迁移标记为 true，使用排序菜单切回 `Active · Priority`。
- **一处实现**：新过滤/折叠逻辑复用 `spaces-sidebar/space-agents.js` 的纯函数，避免在渲染层复制优先级规则。

### 验证

- `node scripts/lint-invariants.mjs`：0 violations（30 mods）。
- `node scripts/check-privacy.mjs`：PASS。
- `node --test --test-concurrency=4 tests/*.test.mjs`：509/509 pass。
- `bash install.sh --skip-tests`：60 mods，doctor 16 ok / 0 warn / 0 fail。
- 真机 GUI（`herdr-app status` 始终 `errors: []`）逐项验证：单 space 折叠/展开并持久化、全局折叠与展开、子行平台图标、space 行 `+` 打开目标菜单、`pane.focus` 后仅子行强选中、Active · Priority 隐藏 idle。


## 2026-12-17 · Spaces 树交互修正第二轮

### 决策

- **局部折叠不再触发自动滚动**：`Show more` / `Show less`、单 space 折叠、全局折叠展开都会短暂设置 `scrollHoldUntil`，渲染层跳过 active space 的 `scroll_to_item`，避免行索引变化把列表拉回 active 位置；`on_size_change` 在 hold 窗口内也不强制滚动。
- **`+` 常驻**：文件夹行与 space 行的新建 `+` 不再依赖 hover，始终预留位置显示，避免悬停时出现布局位移并提高可发现性。
- **scope 点击语义**：有 Agent 子行的 scope 行点击只做展开/折叠，不再切 space；只有点击子 Agent 行才 `pane.focus` 切换目标 tab/pane/space。没有子 Agent 的空 space 仍保留点击 `space.select`。折叠时父行不再因隐藏的 focused 子行而弱化选中。
- **全局折叠覆盖两层**：标题按钮同时折叠/展开所有文件夹与所有已知 space 的 Agent 组；折叠时重置 `showAll=false`，展开时设置 `folded=false, showAll=true`。tooltip 改为“折叠/展开全部文件夹与 Space”。
- **全局导航默认侧栏**：`会话 / Prompt / 定时` 左键默认 `toggle-sidebar-*` 打开右侧边栏抽屉；若同模块已有宽屏标签，则先 dock 回侧栏；右键保留显式宽屏路径。新增 `tabs-names.toggle-sidebar-*` 命令及 `toggleSidebarPanel`，不改动 `tab-tools` 的原有状态机。

### 验证

- `node scripts/lint-invariants.mjs`：0 violations（30 mods）；`node scripts/check-privacy.mjs`：PASS；`node --test --test-concurrency=4 tests/*.test.mjs`：509/509 pass；`herdr-app check` 两个 mod 均 passed。
- 真机 GUI（全程 `errors: []`）：
  - 点击 `日常琐事` scope 行折叠后 active space 保持 `git-herdr-workbench`；点击 `数据同步相关` 下的 `pms 版本每日同步` 子行后 active space 切为 `spd75203e53f884e45873214be96231d1f`、focused pane 切到该 Agent。
  - 全局按钮点击一次后 3 个文件夹全部 folded=true、24/24 scope 全部 folded=true；再点一次后文件夹全部展开、0/24 scope 折叠、0 个 `showAll=false`。
  - 点击 `Show less` 后 `showAll` 变 false，active space 未变，顶部列表位置保持不变（无跳回 active）。
  - 常驻 `+` 点击后 `status.overlays == ['workbench-new-menu']`，菜单锚定在该 space 行且 active space 未变。
  - 依次点击顶部 `会话`、`Prompt`、`定时` 均打开右侧边栏模式，`tab`/active space 保持原终端不变。

## 2026-12-17 · Spaces 全局折叠同步 SSH 机器视图

### 决策

- **全局按钮覆盖 SSH 全部层级**：Spaces 标题的一键折叠/展开除本机文件夹和 Agent 组外，还同步折叠/展开机器视图的主机组、自定义组、组内 idle 抽屉、全局 idle 抽屉与每台机器行；因此 SSH 视图与本机使用同一按钮语义。
- **渲染期采集折叠目标**：`grouped()` 在构建机器视图时记录当前机器行名称（含本机 `null`）与 host/custom group id；`allCollapsed()` 把这些状态的合集作为按钮当前是否已折叠的判据，避免混合状态点击反向。
- **纯函数收口**：`machine-view-core.js` 新增 `setAllGroupFold` / `allGroupsFolded`，统一处理 `foldedGroupIds`、`groupIdleOpen` 与 `idleDrawerOpen`；机器行仍存 `machines.folded`，沿用既有 per-machine 折叠存储。
- **展开行为**：全部展开会打开所有组内与全局 idle 抽屉；全部折叠会关闭它们，保持折叠后的树紧凑且再次点击能一致展开全部。

### 验证

- `node scripts/lint-invariants.mjs`：0 violations（30 mods）；`node scripts/check-privacy.mjs`：PASS；`node --test --test-concurrency=4 tests/*.test.mjs`：510/510 pass；`herdr-app check overlay/mods/spaces-sidebar`：passed；`bash install.sh --skip-tests`：doctor 16 ok / 0 warn / 0 fail。
- 新增 MV6 属性测试：覆盖 `setAllGroupFold` / `allGroupsFolded` 的折叠/展开、idle 抽屉状态，以及 `main.js` 对机器名、组 id、`machines.folded` 和全局折叠调用的接线。
- 真机 GUI（`herdr-app status` 全程 `errors: []`）：
  - 点击全局折叠后：3 个文件夹全部 folded=true、24/24 scope folded=true 且 `showAll=false`、SSH 主机组 `foldedGroupIds` 恢复为折叠、`idleDrawerOpen=false`；截图确认本机与所有 SSH 机器行均收起。
  - 再点击展开后：文件夹全部展开、24/24 scope 全部展开、`foldedGroupIds=[]`、`idleDrawerOpen=true`、组 idle 抽屉全部开启；截图确认本机与 SSH 分组展开。
  - 再次点击恢复紧凑全折叠状态。

## 2026-12-17 · 显式创建目标与 Power Tools 布局锁定

### 决策

- **新增文件夹/ Space 必须显式选择目标设备**：Spaces 标题栏、机器/根右键菜单、`Cmd+N` 与命令面板统一打开创建目标对话框，不再直接落到隐式 Focus/active space 机器。纯逻辑收口在 `spaces-sidebar/create-target-core.js`（设备列表本机优先并汇总 `machines()` / `spaces()` / 已知机器名；文件夹按 `on` 归属过滤；选择跨设备时回落为空），界面在 `target.js`。
- **Space 目标包含设备与文件夹**：New space 对话框先选设备，再列出该设备下的文件夹（含 `No folder / device root`）；文件夹列表随设备切换实时刷新。创建时仍沿用该设备 home 作为新 space 的初始目录，成功拿到 space id 后调用 `model.moveSpace` 归档到所选文件夹；仅当选择了文件夹才归档。创建后自动展开目标机器行与文件夹，确保新 space 可见。
- **新建文件夹指定归属**：New folder 对话框选择设备并输入名称，`model.addFolder(..., selection.machine)` 写入 `on` 字段；保存后通过 `foldCmd` 展开对应机器行。创建成功才关闭对话框，空名称时 Save 不可用。
- **旧入口兼容**：文件夹行 `+` 和既有 `folder` 创建请求仍通过 `resolveCreateRequest` 解析到文件夹所属机器；`naming` 只保留重命名、围绕已有 space 建文件夹、机器分组命名等场景。
- **Power Tools 布局锁定**：安装配置合并将 `shared.json.layout` 强制为 `herdr-powertools`，并将旧默认快捷键 `cmd-shift-l: layout.switch`、`cmd-n: space.new` 迁移为 `spaces-sidebar.layout-locked` 与 `spaces-sidebar.new-space`（只迁移旧默认值，用户自定义绑定不覆盖）；`Cmd+Shift+L` 仅弹 toast 提示，不再切换布局。安装输出不再提示按快捷键换布局。
- **已知边界**：该锁定由安装配置与快捷键层实施，不拦截应用内命令面板/窗口菜单主动切换布局；如需要物理级锁定需额外平台守护进程。

### 验证

- 新增 `tests/spaces-create-target.property.test.mjs`（CT1-C4）：设备列表去重排序、跨设备文件夹拒绝、创建请求解析、对话框接线断言、安装器布局锁定与快捷键迁移/自定义保留。`node --test tests/spaces-create-target.property.test.mjs` 4/4 pass。
- `node scripts/lint-invariants.mjs`：0 violations（30 mods）；`node scripts/check-privacy.mjs`：PASS；全量 property tests 514/514（其中 `docview` P20 偶发一次 76.1ms 阈值抖动，单独复跑 20/20 pass）。
- `bash install.sh --skip-tests`：doctor 16 ok / 0 warn / 0 fail；`herdr-app check .../spaces-sidebar` passed；`herdr-app status` 全程 `errors: []`、`layout: herdr-powertools`。
- 真机 GUI（截图 + 桌面点击 + 状态回读）：
  - `Cmd+N` 打开 New space 对话框，显示 This computer 与全部 SSH 机器行；切换远端设备后文件夹区变为空并显示“No folders on this device yet”，确认设备联动。
  - 标题栏“新增文件夹”打开 New folder 对话框，输入名称后 Save 由不可用变可用；Esc 关闭未产生文件夹。
  - 选择本机已有文件夹创建测试 space，`herdr-app ls` 从 24 增至 25，`shared.json` 中目标文件夹 spaces 数 9→10；随后 `space.close` 关闭测试 space，spaces 回到 24、目标文件夹回到 9，确认无残留。
  - 按 `Cmd+Shift+L` 后 `status.layout` 仍为 `herdr-powertools`，仅出现提示 toast，未切换布局。

## 2026-12-17 · 创建对话框排版统一与 Spaces 会话右键

### 决策

- **对话框字号统一**：`.target-picker` 根节点继承菜单字号 `12.8`，设备/文件夹行名称显式 `12.8`，与 `menu.js` 和 `naming.js` 的 11.5 标签、12.5 按钮、15 标题形成统一层级，修复此前行名继承默认大字号导致的突兀。
- **复用 Agents 会话菜单**：Spaces 树的 Agent 子行（会话行）新增右键处理，直接以现有 `mark-agents-unread` popup 打开原菜单（`props.menu.address`），复用“设为未读/置顶/复制引用/复制位置 ID/复制会话 ID/Prompt Queue/Handoff/Close”全部动作与图标，不在 spaces-sidebar 复制一份菜单实现，也不跨 mod import。

### 验证

- 新增 CT5 源码断言：目标对话框字号继承与行名称字号、会话行右键打开 `mark-agents-unread` 菜单的接线。
- `node scripts/lint-invariants.mjs`：0 violations（30 mods）；`node scripts/check-privacy.mjs`：PASS；`node --test --test-concurrency=4 tests/*.test.mjs`：515/515 pass；`bash install.sh --skip-tests`：doctor 16 ok / 0 warn / 0 fail；`herdr-app check .../spaces-sidebar` passed；真机打开 New space 对话框截图确认字号与 Herdr 菜单/输入框统一，全程 `herdr-app status.errors == []`。

## 2026-12-17 · 创建对话框自适应高度、实时数据与滚动

### 决策

- **对话框按内容自适应**：移除 `openTargetDialog` 的固定 `height`（不再固定 360/440），由内容决定高度；设备/文件夹列表按完整行数 `targetListHeight(rows, 8, 31)` 计算高度，最多 8 行后固定并启用 `overflow_y_scrollbar` 滚动，避免半行裁切与固定空白。
- **数据实时同源**：对话框每次 `render()` 重新读取 `machines()`、`spaces()`、shared 机器偏好与 `model.folders(model.load())`，不再在 `init` 缓存设备列表；选择状态每次按最新设备/文件夹集合归一化。文件夹计数改为 `liveFolderSpaceCount`，与侧边栏一样只统计当前仍在 `spaces()` 中的成员，避免已关闭 space 的陈旧计数。
- **列表适配细节**：行样式对齐 `menu.js`（`px(8)/gap(9)/h(31)`），各分区标签统一 `pt(14)/pb(6)` + `font_medium`；设备默认选择不在可视区时在初始化后滚动到选中行；无文件夹时提示行也按 31px 固定行高参与列表高度计算。

### 验证

- 新增 CT6：`targetListHeight` 行高与上限、`liveFolderSpaceCount` 过滤已关闭 space、确认移除固定 height、render 实时读取与滚动接线。
- `node scripts/lint-invariants.mjs`：0 violations；`node scripts/check-privacy.mjs`：PASS；全量测试 516/516 pass；`install.sh --skip-tests` doctor 16 ok / 0 fail；真机打开 New space 对话框截图确认随当前 8 台设备自适应高度、无半行裁切，`herdr-app status.errors == []`。

## 2026-12-18 · 修复 pi 会话恢复后仍显示「恢复 (N)」

### 根因

- `pi` 启动后会把进程标题/argv 改写为 `["pi", "", "", ""]`，Herdr 采集到的 `foreground.argv` 不再包含 `--session <id>`。
- `matchesSuspendedSession` 只按 argv 解析 sessionId，导致：恢复后 `pendingSuspendSnapshot` 仍把因 argv 无法比对的 `pi` 条目计为待恢复；`send-batch` 因 `start-unconfirmed` 误报失败并保留挂起记录；再次点击恢复还可能把已恢复的 `pi` 当作占用终端而重复重建标签页/空间。`agy` 因 argv 保留 `--conversation <id>` 不受影响，所以剩余数字恰好只有 `pi` 数量。

### 决策

- 在 `core.js` 的 `matchesSuspendedSession` 增加受限回退：**仅当 argv 中解析不到任何 resume 会话信息**（不会覆盖「明确是另一个会话」的判断）、条目 agent 为已知会改写 argv 的 `pi`、终端地址与挂起记录完全一致、且终端仍运行同一 agent（`status.app`/`program.key`/`agent`/argv0）并且屏幕标题包含挂起标题时，才判定为同一会话；跨终端或不同标题绝不猜测。
- `restoreSnapshot` 传给 `send-batch` 的条目补上 `agent` 与 `title`，使恢复确认逻辑复用同一判定，不再把已成功启动的 `pi` 误判为 `start-unconfirmed`。
- 在实机核验当前挂起队列 7 条全部已存活后，清空该陈旧队列文件并重载 session-manager，防止后续误触恢复生成重复会话。

### 验证

- 新增 `SS21`：覆盖 `pi` argv 被改写时的 pending 过滤、already-live 判定、不同标题/不同终端不误匹配，以及 `runSendBatchAction` 对 `pi` 恢复启动的确认。
- 用当前实机 7 个终端的真实 `hc get` 输出调用 `pendingSuspendSnapshot`：挂起队列从 7 降为 0；`suspended.json` 已清空；`herdr-app status` 的 `errors` 为 `[]`。
- `node scripts/lint-invariants.mjs` 0 violations；`node scripts/check-privacy.mjs` PASS；全量测试 517/517 pass；`bash install.sh --skip-tests` doctor 16 ok / 0 fail。

## 2026-12-18 · 统一主题化滚动条

### 背景与根因

- 原 UI 大量直接用 gpui-base 的 `overflow_*_scrollbar()` / `Scrollbar`，其默认绘制为 6pt 乌黑实心方块（paper 主题下约 `#959594`），不跟随界面分隔的轻量层级，也没有悬停过渡。
- gpui-base 的 `Scrollbar` 忽略元素样式，颜色由内部主题 token 决定，且明确不支持通过 JS 样式重绘，因此改为在原生 `Scrollbar` 外统一加一层受控滚动轨道。

### 决策

- 新增共享模块 `scroll-lane.js`（canonical 在 `overlay/mods/spaces-sidebar/scroll-lane.js`，经 `scripts/sync-shared.mjs` 镜像到 19 个使用 mod）。
- `scrollLane(id, axis, options)` 用 `w(10)` 的绝对定位轨道包裹原生 `Scrollbar`，默认 `mode:"hover"`、`opacity:0.42`、`hover:0.86`；在 paper 主题下静默态约 `#d2d2cf`，与 Herdr 1px 分隔线同层级，悬停时加深；纵向/横向分别贴右/贴底，支持 `top/bottom/left/right` 定位。
- 全仓 36 个 mod 文件、全部滚动条统一迁移：`overflow_*_scrollbar()` 改为 `overflow_*_scroll()` + 同级 `scrollLane(...)`；显式 `Scrollbar` 改为 `scrollLane(...)`（含虚拟列表、CSV 横纵滚动、菜单、弹窗、预览等）。保留各自原有的 `ScrollHandle`/`VirtualListScrollHandle` 与滚动行为。
- 新增 GPUI-7 守卫测试，禁止再直接使用原始 base scrollbar，并要求所有 `scrollLane` 引用导入共享模块。

### 验证

- 实机检查：临时将 lane 设为 always 截图确认静默色 `#d2d2cf`、约 3pt 宽，无方块黑条；恢复 `mode:"hover"` 后 `herdr-app status.errors == []`。
- `node scripts/lint-invariants.mjs` 0 violations；`node scripts/sync-shared.mjs --check` 0 drift；`node scripts/check-privacy.mjs` PASS；全量测试通过；`install.sh --skip-tests` doctor 16 ok / 0 fail。
- 未逐一打开全部弹窗做交互回归；各 mod `herdr-app check` 均通过。

## 2026-12-18 · 改名后原位重启改为复用会话重启校验链路

### 根因

- 改名弹窗默认勾选「保存后原位重连空闲 CLI 刷新底部标题」，但 `reconnectLiveSession` 走的是旧的 `session-ops.mjs reconnect`：
  - 先等 rename worker（Node）完成，再串行跑第二个 Node worker；
  - `reconnectLiveTerminal` 固定等待 `ctrl+d 350ms + 900ms + ctrl+c 250ms + 900ms`，再加 4×150ms settle，总时长常达数秒；
  - `hc send` 不带 `--force` 且返回 0 就上报 `ok:true`，完全不验证新 agent/sessionId 是否真正启动；失败会把人留在裸 shell，只能手动再点恢复。
- 实机时间线佐证：改名写入 `overrides.json` 为 10:47:17，而成功的 agy 进程 10:48:10 由新标签页 shell 包装命令启动；`restarting.json` 仍停在 09:15，说明并非 pane-names 重启，而是改名自动重连失败。

### 决策

- 将改名后的自动同步 CLI 标题统一到已验证的会话重启链路：`session-manager/main.js` 的 `reconnectLiveSession` 改为调用 `session-restart.mjs restart-shell-wrapped`（与 pane-names 会话重启共用同一 worker），在当前标签页原位重启：
  - 传入精确 sessionId（优先从 `resume_command` 解析）、agent、目录，开启 `abortIfEscalatedFromIdle`；
  - 验证新 PID/agent/sessionId/稳定 settle，才认定成功；
  - 若失败且终端安全回到 shell，自动执行一次 `retry-launch`，不再静默停在 shell；
  - 设置 `session-manager.restarting` 跨 mod 镜像，防止并发重启。
- 性能：跳过 pane-names 外层 preflight/队列等待的额外开销，只在 rename 持久化后启动一次 restart worker，使用 `verifyPollMs:150, settleVerifyMs:350`；实测 mock 全流程约 1.8s（旧路径固定等待即 2.4s+，另有两次 Node 启动与 4×150ms settle），真实 `hc` 二进制下预计约 1s 级。
- 保留 `session-ops.mjs reconnect` 旧函数供既有兼容测试使用，但 UI 主路径不再调用。

### 验证

- 新增 SM28 守卫：主流程不得再出现 `session-ops.mjs reconnect`，必须调用 `restart-shell-wrapped`、`retry-launch`、精确 sessionId、跨 mod 镜像和更快 timings。
- 全量测试通过；`install.sh --skip-tests` 全部 mod check 通过；`herdr-app status.errors == []`。

## 2026-12-18 · 右侧边栏持久 Dock、上下文分层与宽屏兼容

### 根因

- `tabs-names` 把右侧边栏的开关与当前 Space 绑定在 `localStorage["panels"]` 中，`syncPanel` 在每次空间切换时恢复该 Space 的旧面板（没有就隐藏 `panel`），导致切换 scope 时侧边栏忽隐忽现、内容被重置。
- 打开/选中宽屏标签、点击普通标签以及自动隐藏逻辑都会调用旧的 `choosePanel(space, null)`，把“用户打开面板的意图”主动抹掉；离开宽屏后侧边栏不会恢复。
- 右侧面板宽度未纳入持久 dock 状态；大宽度受模板 `max: 900` 限制，重开或模块切换存在被夹取的风险。
- `scheduler` 在窄侧栏模式用 `lastHostContextKey` 监听 Space/Tab/文件夹变化，切换项目时把运行记录视图重置为列表，违反“定时不跟项目/scope 走”的全局语义。

### 决策

- 新增纯状态模块 `overlay/mods/tabs-names/dock-core.js`：
  - 持久状态存 shared `tabs-names.dock` = `{v:1, open, active, width}`；`normalizeDockState` 拒绝非法 slot、规范 alias（`git`→`changes`）并约束宽度。
  - 可见性只由 `dockVisible(state, wideActive)` 派生：`open && active && !wideActive`。scope/space/tab 切换只改变解析上下文，绝不写 dock 状态。
  - `toggleDockState` / `openDockState` / `closeDockState`：点击可见的当前模块是显式关闭；即使该模块在后台存在宽屏副本，也先关闭可见 dock，不跳到旧宽屏副本；再次点击打开；切换模块原位替换 active 且不改变宽度。
  - `rememberDockWidth` 只记录真实用户拖拽/布局几何变化；显示、隐藏、模块切换、scope 切换不改宽度。
  - 声明式内容绑定 `DOCK_BINDINGS`：`prompts` = global；`sessions` / `scheduler` = device；`files` / `changes` / `search` = project；`browser` = scope。`dockContextKey` 对 global 永远返回 null，device 只看机器名，project 同时看机器与目录。
- `tabs-names/main.js`：
  - 移除 `savedPanels` / `savePanel` / `showPanel` / `choosePanel` 和按 Space 恢复逻辑，改为 `ensureDock` + `syncPanel` 派生协调；首次升级用当前实际可见的 panel 迁移，不会从旧 per-space 映射突然打开别的面板。
  - 新增 `openDockPanel` / `closeDockPanel` / `hidePanelForWide` / `showDockImmediately`。宽屏与侧栏互斥仍保持单表面：宽屏标签激活时只临时执行 `layout.hide(panel)`，不改 `dock.open/active`；离开宽屏回到终端后自动恢复同一模块与宽度。
  - 宽度：仅在面板显示时从真实 layout 节点捕获宽度；从隐藏打开时若实际宽度与记录不同才 `layout.resize` 恢复；`overlay/layouts/herdr-powertools.json` 的 `panel.max` 从 900 提升到 1800，避免宽面板恢复被旧上限截断。
  - `toggleSidebarPanel` 复用 `togglePanel` 统一状态机，修复在另一个宽屏模块激活时左侧全局入口直接开侧栏导致的短暂双表面竞态。
- 内容语义：
  - Prompt 侧栏保持模块内部全局 store 与状态，不读取 scope 作为列表上下文；切项目/设备/scope 只保留同一实例与相同列表。
  - Scheduler 删除 `lastHostContextKey` 与按 host context 自动退出运行视图的逻辑，切项目/scope 不再重置视图或中断全局任务列表；原有显式“全部任务 / 当前项目”筛选保留为用户主动选择，不删除旧功能。
  - Sessions 维持设备维度（active space 的 machine 变化时由现有 selectedMachine 切换）；Files / Git / Search 继续由各自 workspace location / scope folder resolver 随当前 scope 更新。
- 全局导航元数据 `GLOBAL_NAV_SPECS` 补 `binding` 字段（sessions=device、prompts=global、scheduler=device），与 dock 绑定表一致，不改动左右键命令、tooltips 或既有入口。

### 历史 Git 能力回盘（不回退核对）

- `c210336` Files 工作区 / wide-files-panel / docview：未改 files-workspace、file-editor、docview；`FW11` 单表面、`FW16` 400 轮状态机、`FW6/FW12` tab 绑定、`FW17` 性能守卫均保留。
- `8b7101a` Codex 风格全局导航：保留 expanded/compact/rail、sidebar hidden 顶层回退、左键侧栏/右键宽屏命令；仅新增 binding 元数据。
- `40e9dcd` 会话重启、队列保护、Spaces 机器视图、Agent 排序：未触及；相关测试通过。
- `7de2e5e` Git 面板 forge profiles / local sync / PR/MR / worktree / tree/refs：未改 git-panel；历史测试通过。
- `d40685f` 主题滚动条、会话恢复：未改 scroll-lane；session/scheduler 相关断言按新 dock 语义更新。
- `tabs-names` 原有 tab 拖拽、tab 右键菜单、close/return tab 安全、`tab-tools` 字节一致、单表面互斥（TT11/TT12/TT13/HB9）、top-right 图标与窗口控制、workbench 新菜单、链接/HTML/Web 路径均保持；仅将 `RS3` 的“openToolTab 关闭侧栏”断言更新为“临时隐藏 side 栏且保留 dock 意图”，以及 `SM21` 的 scheduler host-context 重置断言更新为“不再重置”。
- 新增 `tests/dock-persistence.property.test.mjs`（DP1-DP6）：非法/迁移状态、显式开关与宽度不变、1000 步 scope/tab/wide fuzz、上下文绑定、源码接线与历史守卫、10 万次状态转换 O(1) 性能（实测约 13ms）。

### 验证

- 实机安装后验证（`herdr-app status.errors` 全程 `[]`）：
  - 打开 Prompt 侧栏后切换本地不同 scope，面板保持可见、active 仍为 prompts、宽度始终 980。
  - 点击当前功能显式关闭后 dock `open:false`，切换两个不同 scope 仍保持关闭；再次打开后恢复原宽度 980。
  - 在 Prompt → Git → 定时 间切换模块，body active 依次变更，panel 宽度始终 980。
  - 用户拖拽/调整宽度到 700 后关闭并切换 scope，再打开恢复 700；恢复 980 后最终状态回到 Prompt 可见 / 宽度 980。
  - 打开宽屏标签时 panel 临时隐藏但 dock 仍保留 `open:true, active, width`；返回终端标签后同一 panel 自动恢复（验证后关闭测试宽屏标签，Space 标签数与初始一致）。
  - 最终恢复原 Space / Tab / Prompt 侧栏可见状态，无测试残留。
- 最终代码检查：lint 0 violations、privacy PASS、sync-shared 0 drift、`install.sh --skip-tests` doctor 16 ok / 0 fail；全量 `node --test --test-concurrency=4 tests/*.test.mjs` **525/525 pass**（既有 `GD4` 并发微基准单独运行 390x 通过）。

## 2026-12-18 · SSH 远端文件下载/上传根治

### 根因

- 远端文件右键「下载到本机 Downloads」进入 `file-explorer/ops.js` 的 download 分支，走 `remote-batch.js` 的 `downloadRemoteToDownloads` → `downloadRemoteFile`。
- 旧 `downloadRemoteFile` 在调用本地传输 shell 之前，先用 QuickJS 侧的 `import { mkdir } from "fs/promises"` 对目标目录执行 `mkdir(dir, { recursive: true })`。
- Herdr mod 的 `fs` 能力默认只授予该 mod 自己的数据目录；用户 Downloads 不在 granted write roots 中，因此 Host 直接抛出：
  - `` `/Users/<user>/Downloads` is outside every granted write root; add its directory to capabilities.fs.write in the manifest ``。
- 该错误被 `ops.perform` 捕获后，`main.js` 的 `failed(r)` 没有为 `op: "download"` / `"open-local"` / `"upload"` 分类，落入默认的 move/rename 兜底，于是 Toast 显示误导性的 `Couldn't move it`。
- 上传链路本身走本地 shell 流式 stdin（不调用 QuickJS fs），但同一类临时文件命名/失败清理和成功/失败文案与下载不对称；Windows 的 `hc-stream.mjs` 上传临时文件也未按进程唯一化。

### 决策

- 移除 `remote-batch.js` 的 `fs/promises` 导入与 QuickJS `mkdir`；POSIX 下载改由本地 `sh` 在写临时文件前执行 `mkdir -p "$d"`，和文件管理器的 move/copy/make/trash 走同一受用户授权的本地 shell 路径，不放宽 Herdr 的全局 fs 能力。
- 下载临时文件改为 `"$dst.herdr-dl.$$"`，任何 hc 失败或 `mv` 失败都删除临时文件并返回非零；上传远端临时文件改为 `"$1.herdr-up.$$"`，失败清理；同步更新 `file-editor/hc-stream.mjs` 的 Windows `runUpload` 远端脚本。
- 下载/打开本机/上传失败 Toast 分类明确（`Couldn't download it` / `Couldn't open it locally` / `Couldn't upload it`）；`bring()` 区分本地 `Copied` 与远端 `Uploaded` 的成功/失败文案。
- 明确隐含不变量：
  1. mod 的 QuickJS `fs/promises` 不得用于用户目录写入（Downloads、选中文件所在目录等），只有纯状态/自有 app data 目录可用；
  2. 本地路径守卫与远端路径传输层不可混用；跨主机文件传输必须走独立流式 shell/Node helper；
  3. 临时文件必须按进程唯一命名并在失败时清理，不能留下半截目标或 `.herdr-dl` / `.herdr-up` 残留；
  4. 远端上传必须保留文件名与字节内容、默认拒绝覆盖同名文件（exit 17）；
  5. 文案降级不能把传输错误误归类为 move/rename。
- 性能：保留原 1-RTT 零 Base64 流式 cat/stdin 传输，没有增加网络往返；原本失败的根因是本地目录创建 API 被沙箱拒绝，不是 SSH 吞吐问题。

### 验证

- 新增 `tests/remote-transfer.property.test.mjs`（RT1–RT5）：
  - RT1 源码契约：`remote-batch.js` 不再导入/调用 `fs/promises`，下载/上传必须含唯一临时路径与失败清理，错误标题正确，`hc-stream.mjs` 同步唯一临时路径；
  - RT2 真实本地 shell + fake hc：下载自动创建缺失父目录、保留任意二进制与含中文/空格/括号文件名、成功后无临时文件；
  - RT3 Downloads 同名碰撞自动分配 `name (1)` / `name (2)`，不覆盖已有本地文件；
  - RT4 上传保留二进制与中文/空格文件名，第二次同名上传被拒绝且不覆盖、无 `.herdr-up` 残留；
  - RT5 下载失败不产生目标文件或 `.herdr-dl` 残留，并保留远端 stderr。
- 实机（真实 Herdr app + 真实 SSH 远端）验证：
  - 在已显示的 Files 面板中经真实 `ops.perform` 下载远端 `Downloads` 下的 PDF 到本机 Downloads：文件 36,674 字节，SHA-256 `f433bb480d4da102b713991597074b99e15f5c9bb1ff51b22816a0ca7a231c2d` 与远端完全一致；`herdr-app status.errors == []`。
  - 上传本机临时文件到远端 `/tmp`：远端字节内容一致；再次上传同名文件返回 already exists 错误 Toast，远端原内容未被覆盖；测试后清理远端与本机临时文件。
  - 临时注入到已安装面板的测试命令已完全移除并重新安装最终源码。
- 全量测试 530/530 pass（新增 5 项）；lint-invariants 0 violations；check-privacy PASS；sync-shared 0 drift；install.sh --skip-tests doctor 16 ok / 0 fail。
