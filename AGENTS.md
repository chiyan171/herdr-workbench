# Herdr Workbench UI & Verification Guardrails

1. **Zero-CLS（零跳动）**：确认条、撤销条、行操作条禁止插入主文档流挤压列表，统一使用 `.absolute()` 悬浮层或定高单行（如 `h(32)`）原地武装态；主从详情滚动容器必须使用恒定 `.id(...)` + `ScrollHandle`，禁止按选中项动态拼接 ID 导致整树拆建闪屏。
2. **真单帧 Optimistic UI**：删除、归档、置顶、撤销等高频操作必须在点击瞬间同步更新内存状态、视图选中态与提示并只触发 1 次 `cx.notify()`；后台落盘走 `silent` 模式（成功不二次重绘，失败完整回滚）。
3. **交互改动严禁以静态截图代验收**：凡涉及点击、删除、确认、撤销、弹窗、拖拽的改动，交付前必须完成真实操作链验证（初始态 → 触发动作 → 回读 `herdr-app status` `"errors": []` 与预期反馈 → 撤销/恢复态）；若受锁屏等环境限制无法实机点击，必须在交付结论中直说未测范围，禁止冒充验收通过。
4. **必跑门禁**：`node scripts/lint-invariants.mjs`、`node scripts/check-privacy.mjs`、`node --test --test-concurrency=4 tests/*.test.mjs`、`bash install.sh --skip-tests`。
