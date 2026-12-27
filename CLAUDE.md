# 机器分工与收尾规则

@AGENTS.md

总机和远程机-mac 上的所有 agent 都照做，不用再问用户。

## 机器

- **总机：** 用户在这里操作，用 SSH 连远程机-mac 和 win。只有总机连得上 win。
- **远程机-mac：** 开发，并做 mac 真实测试。连不上 win，不要尝试。涉及 win 的结果写「待总机验收」，不要写「无法验证」。
- **win：** 只做测试验收，没有源码，不在上面开发。总机的 agent 用 SSH 遥控它测试并收集结果；该测就直接测，不用问。
- win 查出的问题在总机或远程机-mac 修都行，agent 按实际情况定。修完后，mac 和 win 受影响的部分都要重测。
- Mutagen 在总机和远程机-mac 之间双向同步，包含 `.git`。动手前先看 `git status`、`git log -3` 和 `git worktree list`；同一时间只有一边改主开发分支。

## 收尾

主开发分支就是开工时主目录所在的分支，可能是 `main`、`dev` 或 `master`。

1. 用平常的 `git worktree add -b` 或 `git switch -c` 建分支，钩子会记下是谁建的、要合回哪里；用别的方式建的，第一次提交时记下。
2. 做完先跑受影响定向测试文件和门禁（`node scripts/lint-invariants.mjs && node scripts/check-privacy.mjs`），全绿、**提交后**再**在后台**运行 `node scripts/finish-work.mjs <分支...>`（首轮 `c=4` 实测约 14 分钟；若触发整文件复核仍可能达 20 到 30 分钟；可设 `HERDR_FINISH_CONCURRENCY` 调整首轮并发）。它先把合并结果测一遍，失败时先针对失败顶层用例做单线程复跑；R2 失败键或次数与 R1 不一致（增减均含）、漏执行、取消，或 R3 命中目标用例（含通过或 `skip`/`todo`）时均自动升级整文件复核防假绿与误拦（R2 整文件确认失败的入口在 R3 直跑整文件；R3 干净 0 命中按新增失败拦截，不回退整文件）。通过后才更新主开发分支，再删掉这些分支和 worktree。没做完的分支不要写进去。
3. 后台启动 `finish-work.mjs` 后**等完成通知，禁止轮询 `wc -l` / `tail` 查日志进度**（结束时脚本会直接打印每轮耗时与失败项摘要）；多个已完成的小分支可一次传给同一条命令，只跑一轮全量测试。
4. 有冲突或测试失败时，主开发分支不会变。上下文接近满格或准备修测重跑前，先 `/compact` 或开新会话，避免在满格会话里反复重算；修好后再运行一次。
5. 在报告里列出它显示的「Still there」，以及「待总机验收」的项目。

过程中不要问要不要合并、清理、继续或在 win 上测试。只有这些情况才停下来找用户，并且一次问完：冲突无法确定怎么取舍、测试修不好、会丢失未提交的工作、会影响生产环境、无法撤销、两种做法结果差别很大。

## 每条规则靠什么保证

| 规则 | 靠什么 |
|---|---|
| 只合并自己建的、已提交的分支，合并结果测试通过才更新主开发分支 | `finish-work.mjs` 拒绝；`reference-transaction` 钩子拦住 agent 直接 `git merge` |
| 不删别人的分支，不删还有独有提交的分支 | `reference-transaction` 钩子 |
| 不删别人的 worktree，不删有未提交改动的 worktree | 建立时自动上锁；`finish-work.mjs` 从不强制删除 |
| agent 不推送 | `pre-push` 钩子；用户自己推送不受影响 |
| 两台机器不同时收尾 | `.git/herdr-finish.lock` |
| 做完要收尾 | Claude 的 Stop 钩子会提醒一次；其他 agent 靠自觉 |
| 机器分工、「待总机验收」、不要反复问 | 靠自觉 |
| 读写 `session-manager.restarting` 锁必须校验 `expiresAt` 并清理过期锁 | `./restart-lock.js` 单一真源 + `LINT-RESTART-LOCK-1` + `LINT-SSOT-1` |
| mod 调用 `draftState()` 必须过 `typed-screen.mjs` 滤除灰色提示 | `./agent-draft.js` 内置校验 + `LINT-DRAFT-CHECK-1` |
| SSH 远端 `hc get`、首屏静默定时与重启二次确认不得沿用本地短超时或异步后判 TTL | `LINT-SSH-TIMEOUT-1` |
| 远端 Git 错误解析必须剥离空白 `remote:` 与分隔行 | `./git-remote-err.js` 单一真源 + `LINT-GIT-REMOTE-ERR-1` + `LINT-SSOT-1` |
| 远端轮询面板（`git-panel` / `git-diff` / `file-explorer`）刷新超时与瞬断须经统一格式化与首次静默降噪，恢复后自动清除刷新提示且不抹掉用户操作报错 | `./remote-refresh-err.js` 单一真源 + `LINT-REMOTE-REFRESH-1` + `LINT-SSOT-1` + `GIT-27`/`GIT-28` |
| 后台轮询 `cost` 退避必须经 `pollThrottleMs()` 封顶（30s），禁止裸写 `this.cost * 4` 导致超时后锁死 120s | `./remote-refresh-err.js` `pollThrottleMs` + `LINT-POLL-BACKOFF-1` |
| QuickJS mod 远端 `exec(..., { on })` 调用必须显式传入 `timeout`，禁止静默继承默认 30s | `LINT-REMOTE-EXEC-TIMEOUT-1` |
| 失败复跑与基线对比先定向跑失败顶层用例，遇 R1/R2 失败增减/取消或 R3 命中目标用例（含通过或 `skip`/`todo`）升级整文件并逐例校验（正文须有 `test` 事件，全跳过下同键 `filehook` 重现亦认可；R2 整文件确认则 R3 直跑整文件；区分包装/文件钩子/用例钩子/正文；`skip`/`todo` 存在即过滤，子例与同名实例按序号区分防互换，Node 24.22+/26+ `entryFile` 定位分片），R3 干净 0 命中按新增失败拦截 | `finish-work.mjs` `planReruns` / `runReruns` + `FIN13` |
| `tests/finish-work.property.test.mjs` `lab()` 隔离不受外层 Agent 会话 ID 变量污染 | `finish-work.mjs` `ID_ENV_VARS` + `tests/finish-work.property.test.mjs` `FIN13` |
| 收尾不轮询日志、先定向测再全量、小分支合批、高水位先 `/compact` | 靠自觉 |

钩子靠 `git config core.hooksPath .githooks` 启用，新克隆的仓库要运行一次。以后被用户纠正时，先看能不能做成检查，再更新这张表。
