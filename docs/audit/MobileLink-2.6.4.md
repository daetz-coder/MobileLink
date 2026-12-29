# MobileLink 2.6.4 用户体验与可靠性审计

## 2.6.5 处理记录

下文保留 2.6.4 的原始观察，行号和失败数对应旧版本。2.6.5 已针对 14 项观察和 5 项风险调整实现。自动回归覆盖消息回执丢失及重启、子代理审批、推送注销、搜索取消与漏查、时钟纠正、文件目录返回、图片缩放、后台同步重试和首条消息恢复。Bridge 223 项通过，移动端 Android 和 iOS 配置分别通过 2941 项，共享客户端 2773 项通过。真实多设备并发、外部推送链路和长时间锁屏仍需实测。

新实现会按批补齐最近 1024 条内的运行时间，并保留首屏和运行中任务优先级。长搜索在手机端提示 200 字符限制。任务结果最多展示 500 个文件、50 条测试命令和 24000 字符摘要，超过时明确标注。未确认交付不会自动重新执行，需要核对原会话。移除连接时若无法通知 Mac，可取消或明确选择仅本地移除。

## 原始审计

2026-12-29 · main · a8044cd · Node v24.22.2

优先处理重复发送、首条消息恢复、失败状态和通知。这几处会让用户难以判断任务到底有没有运行，进而重复提交或错过处理时机。以下 14 项在隔离测试中观察到了具体行为，另列 5 项需结合实际环境确认的风险。优先级按潜在影响和恢复成本排序，未测量线上发生率。P1 建议发布前处理，P2 建议下一轮处理，P3 为边界体验或展示问题。

路径以仓库根目录为基准，M 代表 `upstream/t3code/apps/mobile/src`。行号对应上述提交。

## 已复现的行为

| 编号 | 级别 | 场景与观察结果 | 代码位置与验收建议 |
|---|---|---|---|
| 01 | P1 | 立即发送已被桌面接收但返回报错，另一设备随后发言。重试原消息时，模拟桌面收到第二次 turn/start。同一任务可能执行两遍，真实桌面是否另有去重仍待验证。 | bridge/t3-desktop.mjs 818–835、884–889，bridge/native-host/rpc.mjs 711–722。失败回执被移除，重试只查最新一轮。验收应覆盖跨轮、重启和回执丢失，交付不明时先核对消息 ID。 |
| 02 | P1 | 冷启动读取 11 条刚失败、桌面状态为 idle 的对话，前 10 条显示失败，第 11 条仍是 idle，缺少最新运行 ID。没观察到运行阶段的短任务可能因此漏掉失败提醒。 | bridge/t3-desktop.mjs 314–327、352–370，bridge/task-push.mjs 26。保留首屏优化，后台补齐状态，验证第 11 条及更旧的关注任务。 |
| 03 | P1 | 在多引擎模式先成功读取目录，再模拟 Codex 离线，仍得到上次成功的同一快照，目录本身没有过期提示。首次连接就失败时可返回空目录。用户可能把旧状态当成当前进度。 | bridge/native-host/views.mjs 9–21，bridge/native-host/catalog.mjs 86–123。保留其他引擎，分别显示不可用来源和最后同步时间。 |
| 04 | P1 | 测试命令识别会将 echo npm test 和 npm test &#124;&#124; true 的外层退出码 0 当成通过，也漏掉项目使用的 vp test run。结果会被带进跨引擎复核提示。 | bridge/thread-result.mjs 1、19–22，M/features/review/ThreadResultPanel.tsx 92–95，M/features/threads/ThreadRouteScreen.tsx 663–669。区分命令退出码和测试结论，对复合命令保留原文与不确定状态。 |
| 05 | P1 | 仅子代理有审批请求、父对话没有独立请求时，模拟网关收到 0 条推送。手机本地策略可识别父级的 pendingSubagentRequest，但已注册推送时会跳过本地审批提醒。若上游同步生成父级独立请求，情况不同。 | bridge/task-push.mjs 15–25，M/features/agent-awareness/task-notification-policy.ts 34–49、task-notifications.ts 40。按原请求 ID 合并后通知父对话一次，验证点开后可处理。 |
| 06 | P2 | Android 子目录点“显示更多”后用系统返回键，上级目录请求仍带 offset=200，列表混入子目录旧行。点旧行会用上级路径打开，可能读错同名文件。组件测试模拟了父级更新 path。 | M/features/review/ThreadGitReviewModal.tsx 150–156、184–186，M/features/files/ThreadWorkspaceFiles.tsx 23–63。目录改变时统一重置页码、数据和错误，验证系统返回和界面返回一致。 |
| 07 | P2 | Android 后台同步首次启动被拒，保持前台、任务仍运行、没有新状态事件，推进虚拟时间 120 秒只启动 1 次。30 秒冷却到期没有自动重试。 | M/connection/android-background-sync.ts 99–145。失败后安排有上限的前台重试，关开关、离开前台或任务结束时取消。 |
| 08 | P2 | 一个对话读取失败，另一个正常但无匹配，跨对话搜索只返回空数组。用户无法区分漏查与确实没找到。 | bridge/thread-search.mjs 58–87。返回失败数量和部分结果状态，提供重试。 |
| 09 | P2 | 搜索第一历史页时取消，模拟 8 页仍读取剩余 7 页。长对话快速修改关键词会继续消耗 Mac 资源。 | bridge/thread-search.mjs 7–20、60–65。逐页检查取消信号，共享同一读取时保留仍有订阅者的任务。 |
| 10 | P2 | 26 个变更文件只返回 25 个，缺少截断标志。摘要、测试记录、命令也分别限制到 12000 字符、12 条和 300 字符。复核时可能遗漏文件。 | bridge/thread-result.mjs 10–22。返回实际总数、截断信息和查看完整结果入口，复核提示也标注缺失范围。 |
| 11 | P2 | 设备时间快一小时，记录访问后校准时间，正确时间的访问被拒绝。期间新回复的时间可能早于已读时间。 | bridge/thread-visits.mjs 87–94、103–123。限制未来时间并修复已有异常记录，验证多端未读标记。 |
| 12 | P3 | 两个查询前 200 字符相同，仅第 201 字符不同，仍得到命中。粘贴长报错检索可能定位错误。 | bridge/thread-search.mjs 119。完整匹配或明确提示长度限制。 |
| 13 | P3 | 新增两行的未跟踪文本文件在 Git 汇总中为 +0/-0，详情可单独读到补丁。 | bridge/thread-git-review.mjs 175–203、245–254。未统计时标记未知，或按需计算小文件行数。 |
| 14 | P2 | 已注册设备停止刷新且没有发 remove，随后发生失败，模拟网关仍收到 1 条消息。移动端删除连接后只遍历剩余连接，未发现为已移除连接注销的调用。停止刷新本身也可能只是 App 休眠，不能直接视作解绑。 | M/state/use-remote-environment-registry.ts 181–196，M/features/agent-awareness/task-push.ts 104–140，bridge/task-push.mjs 149–184。显式移除时注销，离线时补偿，Mac 侧提供设备撤销。仅验证推送请求，未投递真实通知。 |

## 还需验证的 5 项风险

1. **P1 首条消息失败后可能丢失原文。** bridge/native-host/thread-routes.mjs 125–153 在会话已创建、首次发送报错时返回 threadId 和 warning。M/features/threads/NewTaskRouteScreen.tsx 289–329 先替换路由再弹出告警。若桌面确实没收到，当前输入框会消失。应保留可复制、可恢复的首次输入，回执不明时避免自动重发。
2. **P2 关注按钮存在先读后写的竞态。** M/features/review/ThreadGitReviewModal.tsx 51–82、168–170 在首次读取前将未知状态当作未关注，且旧请求晚到可以覆盖刚写入的结果。用慢网延迟读取并快速切换验证，加载时禁用按钮并丢弃旧响应。
3. **P2 推送令牌刷新可能读回旧值。** M/features/agent-awareness/task-push.ts 20–38、137–140 删除缓存未等完成就刷新注册。若旧值先被读回，可再次进入内存缓存。应模拟安全存储延迟、令牌轮换和网关拒收，确认新令牌生效。
4. **P2 目标命令未固定提交时的运行模式。** M/state/use-thread-composer-state.ts 1003–1043 只带模型等字段，M/state/thread-outbox-model.ts 130–149 会回退到发送时的会话模式。两平台均有失败断言。需确认离线排队期间切换模式的预期，未证明实际发生权限提升。
5. **P2 关闭分叉弹窗后可能被迟到的响应带走。** M/features/review/ThreadGitReviewModal.tsx 117–145 的分叉请求未随关闭失效，M/features/threads/ThreadRouteScreen.tsx 674–678 在成功回调中直接导航。慢网下关闭并转入另一对话，再释放响应，验证不会打断当前阅读。

## 回归与覆盖范围

| 运行项 | 结果 |
|---|---|
| 根目录 npm test | 215/215 通过，覆盖 Bridge、队列、引擎适配、文件、用量、安装等已有用例 |
| 移动端 Android 配置 | 242 个测试文件，2930/2935 通过 |
| 移动端 iOS 配置 | 242 个测试文件，2932/2935 通过。两套配置共享大量用例 |
| effect-tsgo tsrs --noEmit | 无类型错误，30 条建议 |
| 补充测试 | Android 两项定向断言均重复失败，见 06、07。Bridge 隔离脚本输出其余 12 项观察结果 |
| USB Android 实机 | 23049RAD8C，已安装 2.6.4。16 条可见进程退出记录为 11 次包更新、5 次用户请求。记录范围内未见崩溃或 ANR，不能据此排除问题 |

两平台共有的 3 项失败包括第 4 条风险，以及 React Compiler 跳过 ConnectionsNewRouteScreen.tsx:133 和 UsageRouteScreen.tsx:39 的优化。后两项涉及 try/catch 内条件表达式和 finally，未证明页面打不开或卡顿。Android 独有两项为 ThreadMarkdownImage.test.tsx:355、390。ZoomableImagePressable.tsx:37–39 只在 iOS 实现内联捏合，Android 走普通 Pressable。应分平台测试，Android 双指松开是否误触预览仍需手测。

本轮检查了 MobileLink 的主要交互链路和现有自动化覆盖。未覆盖全部上游代码、每个引擎和设备的组合。未安装或覆盖现有客户端，未操作真实聊天、执行真实任务或向外发通知。未做 iOS 实机、真实断网切路由、Mac 锁屏、系统杀进程、长时间耗电和安装升级回滚验收。尚不能据此判断线上发生率或保证无其他缺陷。

## 复查

在根目录执行以下命令。观察脚本创建独立临时目录，使用模拟桌面、模拟推送和临时 Git 仓库，不连接真实服务。

```sh
npm test
node docs/audit/mobilelink-2.6.4.mjs
cd upstream/t3code/apps/mobile
export PATH="$PWD/../../node_modules/.bin:$PATH"
T3_MOBILE_TEST_PLATFORM=android vp test run --project unit --project react --maxWorkers=2
T3_MOBILE_TEST_PLATFORM=ios vp test run --project unit --project react --maxWorkers=2
effect-tsgo tsrs --noEmit
```

两项 Android 定向检查已合并为正式测试。在上述移动端目录执行 `T3_MOBILE_TEST_PLATFORM=android vp test run ThreadWorkspaceFiles android-background-sync --maxWorkers=2` 即可复查。观察脚本中“不再刷新”模拟的是 App 休眠，推送仍应保留。显式移除的结果见 tests/task-push.test.cjs。
