# Herdr Workbench UI & Verification Guardrails

1. **Zero-CLS（零跳动）**：确认条、撤销条、行操作条禁止插入主文档流挤压列表，统一使用 `.absolute()` 悬浮层或定高单行（如 `h(32)`）原地武装态；主从详情滚动容器必须使用恒定 `.id(...)` + `ScrollHandle`，禁止按选中项动态拼接 ID 导致整树拆建闪屏。
2. **真单帧 Optimistic UI**：删除、归档、置顶、撤销等高频操作必须在点击瞬间同步更新内存状态、视图选中态与提示并只触发 1 次 `cx.notify()`；后台落盘走 `silent` 模式（成功不二次重绘，失败完整回滚）。
3. **交互改动严禁以静态截图代验收**：凡涉及点击、删除、确认、撤销、弹窗、拖拽的改动，交付前必须完成真实操作链验证（初始态 → 触发动作 → 回读 `herdr-app status` `"errors": []` 与预期反馈 → 撤销/恢复态）；若受锁屏等环境限制无法实机点击，必须在交付结论中直说未测范围，禁止冒充验收通过。
4. **必跑门禁**：`node scripts/lint-invariants.mjs`、`node scripts/check-privacy.mjs`、`node --test --test-concurrency=4 tests/*.test.mjs`、`bash install.sh --skip-tests`。
5. **Space 严格跟随与切换抢占**：Files / Git / 会话管理等面板一律严格跟随当前激活 Space 的 `machine`（本机显示本机、SSH 显示该 SSH 主机，顶部仅放紧凑远程状态角标，禁建手动设备切换栏）；路径解析必须校验 pane/tab 归属与同 `machine` 隔离，切 Space 时立即抢占旧机在途异步请求（`reqSeq`/`context` 校验）并绕过旧机耗时节流。
6. **远端 SSH 性能与缓存底线**：远端树/仓库加载一律走 1-RTT 合并批处理 + 非阻塞后台刷新（禁阻塞在 `git status --ignored=matching` 或远端串行 `gitRoot()` 循环）；树折叠保留内存缓存并后台投机预取子目录；冷切走 Tier-2 磁盘 SWR 缓存，凡含 `Map`/`Set` 字段必须显式转数组序列化并在反序列化时重建（防 `JSON.stringify(new Map()) -> {}`）。
7. **QuickJS 1024 Host-Task 与 50ms 帧预算底线**：`render()` 禁止同步跑 `O(N*M)` 重建或无去重 `cx.spawn()`（统一单次快照 + 延迟合并）；daemon/forge `fetch()` 必设超时，后台定时器须守 `visible` 与单飞锁，离线 SSH 必退避；关键 `nextCommand()` 必包 `try/catch`，`watchFolder()` 与 UI 句柄必在 `close()` 清理；`install.sh` 保持 `rsync -rc`。
8. **单面互斥与历史 Bug 实证防回归**：5 个自包含模块（`会话`/`Prompt`/`定时`/`Git`/`标注`）宽屏 Tab 与右侧边栏严格互斥，动态检测 `isStandaloneNow`；每修一类历史 Bug 必须补行为级随机 Fuzz 属性测试并实证「修前必挂、修后全过」（禁仅用源码正则替代行为不变量验证）。
