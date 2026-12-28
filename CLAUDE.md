# 机器分工与收尾规则

@AGENTS.md

## 机器

- **总机：** 用户在此操作，SSH 连远程机-mac 和 win（仅总机可达 win）。
- **远程机-mac：** 开发与 mac 实测；连不上 win，涉及 win 写「待总机验收」，勿写「无法验证」。
- **win：** 仅测试验收，无源码；总机直接 SSH 遥控验收并收集结果，勿反复询问。
- Mutagen 双向同步总机与远程机-mac（含 `.git`）；动手前查 `git status`、`git log -3`、`git worktree list`，同一时间仅一边改主开发分支。
- 修完问题后，mac 和 win 受影响部分都须重测。

## 收尾

1. 用 `git worktree add -b` 或 `git switch -c` 建分支（新克隆先跑一次 `git config core.hooksPath .githooks`）。
2. 先跑受影响定向测试和门禁（`node scripts/lint-invariants.mjs && node scripts/check-privacy.mjs`），全绿提交后在后台跑 `node scripts/finish-work.mjs <分支...>`（可设 `HERDR_FINISH_CONCURRENCY`；多分支合批一次收尾）。
3. 启动后台 `finish-work.mjs` 后等完成通知，禁止轮询 `wc -l` / `tail`。
4. 失败或冲突时主开发分支不变；高水位上下文先 `/compact` 或开新会话再修重跑。
5. 报告列出 `Still there` 与「待总机验收」项。仅在冲突无法取舍、测试修不好、会丢未提交改动、影响生产、不可撤销或方案差异大时一次问清用户。

## 非代码门禁与自觉规则

- 合并/删分支/禁推/互斥锁：`.githooks/`（`reference-transaction`、`pre-push`）、`finish-work.mjs`、`.git/herdr-finish.lock`、`.claude/settings.json` Stop 钩子。
- 机器分工、「待总机验收」、不轮询日志、先定向后全量、小分支合批、高水位先 `/compact`：靠自觉。
- 静态与 Token 约束真源：`scripts/lint-invariants.mjs`、`scripts/check-design-tokens.mjs`（不再在此重复抄表）。
