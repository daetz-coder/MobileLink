# 更新记录

按日期记录 MobileLink 的版本更新，最新条目在最上方。

## 2026-12-29

**2.6.5 · 消息重试、任务提醒与 Android 交互**

- Codex 立即发送和追加指令会记录交付状态。回执丢失后先核对历史，无法确认时提示检查原对话。新会话首条消息未确认时保留原文，目标命令沿用入队时的运行模式。
- 分批补齐较早任务的状态，显示 Codex 离线缓存时间，修正设备时钟偏差导致的已读异常。已配置推送时，子代理审批可通知父会话，移除连接时尝试注销推送。
- 搜索提示部分失败和长度限制，取消后停止翻页。任务结果显示命令退出码、更多变更文件和截断提示，Git 汇总计入小型未跟踪文本文件。
- Android 支持对话图片双指缩放，修复系统返回上级目录后列表混杂的问题，后台同步启动失败时在前台重试。关闭工作区后，迟到的分叉响应不会自动跳转。

请先升级 Mac Bridge，再覆盖安装 App，保留原有配对。

## 2026-12-28

**2.6.4 · 子代理对话与 Android 回复排版**

- Codex、Claude Code 和 Antigravity 的子代理可打开已保存的独立对话，查看任务、工具调用和回复。没有独立记录时，仍可展开已有的任务说明或结果。
- 修复子会话 ID 晚到时卡片无法跳转的问题。Antigravity 在任务结束后保留子会话入口，同一次调用中的多个子代理分别显示。
- Android 在流式回复结束时重新测量正文高度，减少正文与时间戳之间的空白。
- 调整环境菜单和切换入口的位置，并修复连接线路的类型定义。

请先升级 Mac Bridge，再覆盖安装 App，保留原有配对。

## 2026-12-26

**2.6.3 · IP 直连 HTTPS**

- Android、iPhone 和 iPad 从设备保存的配对信息读取 HTTPS 地址和端口，使用同一主机的 WSS 连接。不再从安装包读取中继地址，也不再向备用域名发送连接请求。
- 「IP 直连 HTTPS」要求填写 IP 地址，证书须覆盖该 IP。已配对公网 IP 的 MobileLink 环境不会自动添加其他主机。手动配置的私网和 SSH 线路仍可单独使用。
- 如果旧环境保存的是域名，在该环境选择「添加线路」，用 IP 地址和配对码连接同一台 Mac。确认 IP 线路已连接后再移除旧域名。已经保存 IP 的设备可直接覆盖升级。

**2.6.2 · iPad 启动修复与高清图标**

- 修复 iOS 安装包因缺少 React 动态库导致的启动闪退。个人团队签名构建不启用远程推送和系统分享扩展。
- 调整 MobileLink 图标的线条和交叠间距。iOS 使用从 SVG 直接导出的 1024 像素平面图层，Android 自适应图标和网页使用同一份矢量图形。
- 官网新增 [iPad 分栏对话](docs/showcase/screenshots/ipad.png) 和 [iPhone 对话](docs/showcase/screenshots/iphone.png) 演示。截图来自使用虚构数据的 Apple 模拟器。
- Mac Bridge 向已配对的客户端报告已安装版本，方便核对升级结果。

**2.6.1 · 对话权限、模型选择与发送队列**

请先升级 Mac Bridge，再更新手机 App。沿用原来的地址和配对码即可。[模型与权限设置](docs/setup.md#模型与权限)

- **新建对话**。Codex、Claude Code 和 Antigravity 可以在发送首条消息前选择权限、模型和可用的推理强度。创建失败时显示 Mac 返回的原因。若会话已创建但首条消息未确认，先检查对话再决定是否重发。
- **Codex**。修复切换权限时出现的 `Unsupported desktop operation: thread.runtime-mode.set`。从桌面设置和本机索引读取权限，支持四档切换。模型列表支持分页，找不到所选模型或推理强度时会重新查询。会话列表覆盖不同模型服务商。
- **Claude Code**。从本机 CLI 读取可选模型与推理强度。未手动选择权限时参考会话记录和本机配置，保留原生 `plan` 和 `dontAsk`。修复发送时沿用旧模型或丢失推理强度的问题。
- **Antigravity**。手机新建对话默认需审批。已有 IDE 会话可沿用桌面设置，手动指定权限后通过 ACP 续聊，按工具返回的选项处理审批。修复长对话续聊、后台任务状态、延迟回复和历史回放遗漏手机消息的问题。
- **发送与缓存**。可查看投递状态、编辑未发出的消息。设置被明确拒绝时，消息退回草稿，连接中断时仍会重试。未指定权限的待发消息沿用投递时的会话设置。串行写入离线缓存，减少大对话并发保存时的锁冲突。
- **Gemini Desktop**。Mac 锁屏时，手机显示等待解锁的消息。配置[可选 Chrome 扩展](docs/gemini-desktop.md#mac-锁屏期间)后，可在已核对的原对话中续发纯文本。桌面附件和审批仍需解锁。
- **连接、通知与用量**。支持已配对中转 IP 与域名之间的故障切换。修复重连后重复提醒及未读状态丢失。可分别刷新各引擎额度，失败时保留上次成功读数，Token 统计支持切换简写和精确值。

## 2026-12-22

**版本：2.6.0 Bridge 更新（四引擎可靠性加固、防重发与用量统计优化）**

- **Codex**：手机未指定推理强度时保留桌面本地设置；按请求 ID 去重派发并在最新轮次已存在时跳过重复发送；大尺寸 PNG/JPEG/WebP 图片附件自动缩放到 1536px 以内；修复历史分页游标循环，订阅实时推送最新 Provider 状态，模型校验失败后允许用原请求 ID 重试并按需获取连接。
- **Antigravity**：对齐手机轮次与桌面模型选择；外部取消后自动暂停队列，避免后续指令误发；为 ACP 握手与生成空闲增加超时保护；数据库监听失败后可在刷新时自动重建。
- **Gemini Desktop**：写入异常只暂停受影响的单个会话，不阻塞其他对话；审批操作与发送、历史同步串行执行；校验 macOS 辅助功能返回值并移除可能覆盖剪贴板的取文模式。
- **Claude Code 与桥接底座**：为 Claude 后台任务 `lsof` 查找增加超时并保留 CLI 失败诊断信息；Claude 与 Antigravity 目录读取失败自动退避；畸形工作记录游标返回 HTTP 400。
- **用量统计与精简打包**：去重 Token 用量历史并验证晚落盘记录不重复计数，同步刷新 Codex 限额、并发刷新通知所有调用方；移除无用的 YAML 依赖，显著精简 Mac 桥接单文件包体积。

## 2026-12-18

**版本：2.6.0（离线历史、消息搜索与连接恢复）**

- **离线会话**：设备保存已加载的会话历史和阅读位置。离线消息搜索按项目筛选，并支持跳转到匹配消息；旧缓存会在搜索时按需建立索引。
- **启动与连接**：Android 优先显示本地会话目录，同时连接 Bridge。完整项目列表从首次布局起即可滚动访问；切换 Wi‑Fi 后主动检查连接，启动时单个延迟任务失败也能继续执行其他任务。
- **历史与发送队列**：长会话可继续翻页查找工具详情。断线重连从最近已接收的事件续传，保留待确认的发送记录，减少重复发送和历史回退。
- **Bridge 稳定性**：并行预热会话目录，隔离并发会话的审批卡片，并在关停时保存仍在处理的详情指纹和 Gemini 工作区记录。

## 2026-12-14

**版本：2.5.0（首个正式开源版本）**

- 全新中英文 README（默认英文，`README.zh-CN.md` 为中文），使用脱敏英文演示数据重新截图并移除视频演示；同步更新 GitHub Pages。
- 手机端 Gemini 图标改为与其他引擎一致的单色图标。
- 移除移动端硬编码默认中转地址、上游 `ascAppId` 及未脱敏截图，加固 `.gitignore`，正式发布于 GitHub Releases `latest`。


**版本：2.4.8（桥接性能优化与稳定性修复）**

- **性能优化**：限制并发 turn 列表请求上限为 6；合并 Git 仓库探测与缓存 ref 列表；跳过引用未变的投影增量工作；防抖 `thread-visits` 已读水位线写入；批量读取 Gemini AX 属性并在空闲时跳过用量扫描；缓存旧版队列读取与空闲线程计数；按分钟桶缓存用量日期格式化；无活跃任务时退避推送轮询。
- **稳定性与边界修复**：
  - `bridge/antigravity-conversations.mjs` 的 `conversationMeta` 缓存键纳入 `.db-wal`，并修复 `startWatching` / `close()` 在异步恢复后泄漏 `FSWatcher` 与定时器的问题；同步修复 `bridge/claude-conversations.mjs`、`bridge/gemini-desktop.mjs` 与 `bridge/t3-connection.mjs` 的停用/重连竞态。
  - `bridge/thread-git-review.mjs` 支持无提交的空仓库（unborn `HEAD`）；`bridge/desktop-queue.cjs` 与 `bridge/thread-visits.mjs` 修复 SQLite 句柄清理与异步持久化竞态。
  - `bridge/gemini-mac-ax.swift` 补齐 `history` 校验、移除强制解包并修复取消与完成竞态；补齐多处空值/数组守卫及 `bridge/task-push.mjs` 原型键隔离。
- **安装与打包脚本**：`tools/install-mac.sh` 在清理旧文件前校验 `node` 路径、向 plist 注入 `EnvironmentVariables.PATH` 并使用 `bootout` / `bootstrap` 重载 LaunchAgent；`tools/distribution/build-bridge.sh` 修复未设置 `MOBILELINK_VERSION` 时的 `set -u` 报错。

## 2026-12-13

**版本：2.4.8（Gemini Desktop 运行态实时同步与轮询优化）**

- `bridge/gemini-mac-ax.swift` 解析侧栏会话标签中的「进行中 / in progress / running」状态并结合窗口停止按钮状态，在 `list`、`inspect` 与 `scan` 输出中为每个会话返回 `running` 字段。
- `bridge/gemini-conversations.mjs` 跟踪 Mac 端主动发起的运行态（3 秒列表节流）：桌面正在生成的会话在手机列表直接显示为运行中，已打开的详情页按 2.5 秒轮询实时刷新并在桌面完成后自动拉取最终回复；同一问题收到更完整的回答时原地更新最后一轮。
- `tests/gemini.test.cjs` 新增桌面端主动发起运行态跟踪与完成后自动同步历史的单元测试。

**版本：2.4.7（Gemini Desktop 接入与实时同步）**

**Gemini Desktop 第四引擎接入与完整能力补齐**

### 桌面审批与过程事件

- `bridge/gemini-mac-ax.swift` 在发送期间保留 stdin 并后台监听，检测到 `AXSheet` / `AXDialog` 时提取标题、正文与按钮列表，经 `approval` 事件推送到手机；手机回传 `approval_response` 后匹配「允许 / 拒绝」类按钮执行 `AXPress`，Mac 端手动关闭弹窗时自动解除等待。
- 新增 `bridge/gemini-permissions.mjs`，把桌面弹窗接入与 Claude / Antigravity 一致的 `runtime-request.respond` 审批路由；`bridge/gemini-desktop.mjs` 为 `send` 提供 `control.write()` 回传通道。
- 发送循环采样回复开头的思考状态行与计划步骤，以 `status` 事件推送；`bridge/gemini-conversations.mjs` 将其投影为 `reasoning` / `dynamic_tool` 条目，轮次结束时统一转为完成、失败或中断状态。
- 新增只读采样命令 `dump-tree`（AX 节点 NDJSON，`MOBILELINK_GEMINI_DUMP_LIMIT` 限流）与 `status`（当前思考摘要与步骤），不获取发送锁、不操作控件。
- 新增运行模式：`approval-required`（默认，弹窗推送到手机）与 `full-access`（`send` 自动点击可识别的「允许 / Allow」类按钮，无法识别时回退手机审批）；会话标题、模型能力与 `thread.runtime-mode.set` 均已接通。

### 桌面轮次自动同步

- `bridge/gemini-conversations.mjs` 对所有已绑定桌面对话在每次打开详情时触发增量同步（4 秒节流），不再只限于首次导入或末尾已标记为进行中的轮次；桌面正忙或扫描期间自动跳过，失败后清除冷却立即允许重试。
- `bridge/native-host/rpc.mjs` 对正在手机端查看的 Gemini 会话使用 5 秒详情轮询，配合上述同步让 Mac 上直接发起的新提问、进行中的思考摘要与计划步骤持续出现在手机上。
- 线程运行状态改为跟随最后一轮：导入的 `inProgress` 轮次让会话显示运行中，桌面结束后下一次同步把同一轮原地转为完成并回到空闲；只有首次打开尚无本地记录的会话会切换一次以填充，之后包括遗留进行中轮次在内的刷新都只在目标已被选中时读取，不抢占 Mac 当前对话；侧栏同步也会对当前选中且仍标记进行中的会话补一次结算。

### 按挂载文件夹自动同步

- `syncSidebarWorkspaces` 默认改为纯只读：只通过 `list` 记录当前选中会话及其挂载文件夹并依此建档，不再自动点选侧栏；需要主动遍历时显式设置 `MOBILELINK_GEMINI_AUTO_SCAN=1` 或传 `{ scan: true }`，单批上限收紧为 10 条。
- `scan` 增加 25 秒时间预算与 `SIGTERM` 中断处理，无论正常结束、超时还是被中断，退出前都会重试切回原选中会话并校验，避免停在别的对话上。
- `bridge/gemini-mac-ax.swift` 识别输入区「附加」与模型选择器之间的工作区标签，在 `list` / `inspect` / `history` 中返回 `workspace`；新增 `scan` 命令（复用发送锁、生成中跳过）依次点选侧栏会话读取工作区并恢复原选中会话；发送时不再把工作区标签的「移除」误判为待移除附件。
- `bridge/gemini-conversations.mjs` 新增 `syncSidebarWorkspaces`：工作区需按全路径或目录名匹配手机端项目根目录才建档，未挂载或未注册目录的对话直接丢弃；空结果缓存 5 分钟，30 秒节流；建档按侧栏顺序排序，首次打开时自动拉取一次桌面历史。
- `bridge/native-host/catalog.mjs` 在目录刷新时汇总各引擎项目根目录并触发同步。

### Swift AX 与离屏虚拟显示器

- `bridge/gemini-mac-ax.swift` 新增垂直 `AXScrollBar`（`AXValue = 1.0`）滚底兜底；优化 `MOBILELINK_GEMINI_COPY_MARKDOWN=1` 下的剪贴板多 UTI 快照与回退恢复（过滤瞬态/`dyn.*` 类型）；支持单次请求级 `model` 参数、`MOBILELINK_GEMINI_ALLOW_MAIN_DISPLAY_MODEL=1` 及模型列表输出。
- 新增 `bridge/gemini-vdisplay.m`（基于 macOS `CGVirtualDisplay`）并在 `bridge/gemini-desktop.mjs` 中实现按需托管（`MOBILELINK_GEMINI_VIRTUAL_DISPLAY=1`），退出时自动回收；同步纳入 `tools/distribution/build-bridge.sh` 与 `tools/install-mac.sh` 打包安装。

### 桥接会话、用量与移动端

- `bridge/gemini-conversations.mjs` 新增桌面历史增量同步（`syncHistory` + `POST /api/mobilecodex/threads/:threadId/gemini-sync`）、动态模型列表与会话模型切换（`thread.model-selection.set`）、队列插队中断（`queued-message.promote-to-steer`）以及文件/图片附件路径透传。
- `bridge/usage-accounts.mjs`、`bridge/t3-connection.mjs` 与移动端用量页（`UsageRouteScreen` / `usageProviders` / `providerColors` / `UsageProviderKind`）接入 Gemini Desktop 额度展示。
- 移动端 `ThreadHeader` / `ThreadRouteScreen` 为已绑定的 Gemini Desktop 会话新增「同步桌面历史」按钮。

## 2026-12-08

**版本：2.4.6（桥接稳定性与流式增强）**

### 会话流式同步

- Claude Code 与 Antigravity 在 Print 模式下实时推送思考过程、工具调用与子代理进度；会话文件在加载期间变化时中止旧版本重放，立即按新版本重新加载。
- Claude 桌面会话活跃时在列表同步显示子代理数量；轮次被中断或报错时保留已产生的思考内容，不再静默丢弃。

### 桥接稳定性

- VCS 状态与分支轮询在退订或断连后不再多跑一轮；增量事件序号单调推进，避免与后续快照撞号。
- 列表变更检测到 revision 变化时，等待对应桥接层刷新完成再合并快照；已归档会话也可查询工作区、预览文件与 Git 状态。
- 会话目录按目录独立防抖，模型与运行状态缓存限制 512 条 LRU；`~/.claude/sessions` 改为共享监听器，避免每个详情页重复创建 `fs.watch`。
- 服务退出时统一回收 watcher、定时器、在途历史加载与子进程。

### 安全与清理

- 已发送附件超过 7 天自动清理；上传接口在接受 `Content-Type` 前先剥离 `; charset=...` 等参数。
- CSRF Origin 校验严格化：校验 `Host` 格式与协议，未启用 `TRUST_PROXY=1` 时不采信回环地址的 `X-Forwarded-Proto`，并拒绝空 origin 放行。

## 2026-12-07

**版本：2.4.5**

### Claude Code 实时同步

- 手机消息可直接送入正在 Claude 桌面 App 或终端中运行的同一会话：桥接服务通过该会话的跨会话收件箱 socket 转发，桌面端实时显示为来自 MobileLink 的跨会话消息，不再需要退出并重开桌面 App。
- 桌面会话正在执行时，手机消息先排队，等当前轮结束后再送入；只有手机端选择「监督」（`approval-required`）的会话仍走独立续聊进程，其余权限模式的桌面会话（包括 `default`、`plan`）都直接接收消息，避免两个进程同时写同一份会话记录。
- 手机端会剥离跨会话消息的外层封装，直接显示消息正文；桥接服务重启后，未完成的转发轮次标记为已中断，不会一直显示为运行中。

### 用量统计

- Antigravity 用量历史改为读取 `brain/*/.system_generated/logs/transcript.jsonl` 原生记录，按 `step_index` 去重并计入思考 token；扫描时只保留 token 字段，不再把整行提示词和工具输出留在内存里。
- Antigravity 配额窗口过滤 `disabled` 的 bucket，并把 `0`、空值或 1970 纪元时间统一视为「无重置时间」。

## 2026-12-06

**版本：2.4.4（分发结构更新）**

### 分发与目录结构

- Mac 桥接运行时代码独立到 `bridge/`，测试移到 `tests/`，构建与打包脚本移到 `tools/`，移除混杂的 `scripts/` 目录。
- 安装脚本只部署 `bridge/`，不再把测试、Android 构建和打包脚本复制到用户运行目录。
- 新增 `MobileLink-bridge-macos.tar.gz`：桥接服务打成单文件 ESM，目标 Mac 无需 `npm ci`。
- 新增 `install.sh` 一键安装（下载、SHA256 校验、注册登录服务）和对应的 `uninstall-mac.sh` 一键卸载。
- 发布产物拆分为桥接包、`MobileLink-android-arm64.apk`、`SHA256SUMS` 和 `MobileLink-source.tar.gz`；源码归档保留完整源码与许可清单，但排除宣传媒体。
- 仓库保留 bridge 与 apk 两个构建工作流，但默认停用；发布改为本地构建后上传 GitHub Releases，桥接包不再依赖 Android 工具链。

### 命名与兼容

- 对外标识统一为 `mobilelink`：包名、默认状态目录 `~/.mobilelink`、LaunchAgent `com.mobilelink.bridge`、日志目录和环境变量 `MOBILELINK_*`。
- 旧状态目录 `~/.mobilecodex`、旧环境变量和旧 LaunchAgent 保持兼容；安装脚本会停止并移除旧服务。
- URL Scheme 改为 `mobilelink` / `mobilelink-dev` / `mobilelink-preview`，同时继续接受 `t3code` 系列链接。
- 清理废弃的 `dist/`、上游残留 app 目录和旧构建产物；宣传图移到 `docs/marketing/`。
- README、配置指南和宣传页同步 Releases 下载、标签发布和真机验证说明；`SHA256SUMS` 覆盖桥接包、APK 和源码归档。

## 2026-12-05

**版本：2.4.4**

### 性能

- 线程详情流式更新改为增量：首次仍发快照，同一实体的消息、工具输出和状态变化通过领域事件推送，删除、窗口前移或重排等结构变化才回退全量快照。400 行窗口的单次更新载荷从约 368 KB 降到约 0.3 KB。
- Git 状态、分支和仓库信息增加短 TTL 缓存与并发合并；同一 workspace 的重复读取共享一套子进程，冷读从 9 次 `git` 调用降到 8 次。
- Catalog 变更检测不再逐行 `JSON.stringify`，改为逐行深比较；多个桥接源的合并改为一次完成并只排序一次，没有变化时复用原对象和数组。
- Metro 打包固定 2 个 worker，流式输出期间不再按 CPU 核数占满机器。

### 构建与分发

- 新增 `scripts/build-resources.sh` 统一限制安装和构建资源：Gradle 2 个 worker、JVM 按 2 个 CPU 计算、Gradle / Kotlin 堆 2.5 / 1.5 GB、Node 2 GB、Ninja 2 个任务；16 GB 机器峰值控制在约 6–8 GB。
- AGP 不传 `-j` 的问题通过 `cmake.dir` 指向 Ninja 包装器解决，真机 Debug 构建的并发 C++ 编译进程从 14 个降到 4 个。
- 新增 `npm run deps`，用统一的并发上限安装根目录与移动工作区依赖。
- 文档补充资源上限、低占用构建参数和 `MOBILELINK_NINJA_JOBS=0` 的关闭方式；`AGENTS.md` 同步安装与构建规范。

## 2026-12-04

### Antigravity 引擎接入

- 新增 Antigravity 引擎：手机端可以查看 Antigravity 会话历史、新建或续聊、切换模型与推理强度、停止当前轮。
- 模型列表改为从 ACP 会话动态发现，按“基础模型 + 推理强度”分组；选择结果会映射回 Antigravity 实际接受的具体模型 ID。
- 新增运行时权限模式，与 Codex / Claude 的选项保持一致：
  - `approval-required`：每个受保护的工具调用都先询问手机。
  - `auto-accept-edits`：读文件和编辑自动放行，执行命令等操作仍询问。
  - `auto`：只对执行命令询问。
  - `full-access`：沿用原来的打印模式，不再询问。
- 非 `full-access` 的轮次改走 ACP 长连接，受保护工具调用会作为审批卡片推送到手机，可直接在手机上允许或拒绝；停止轮次会同时取消会话并拒绝所有未决请求。
- 会话历史改由 ACP 回放重建，再与 Antigravity 数据库 `steps` 表中的真实时间戳配对，历史气泡和工具调用显示实际发生时间。
- 同时索引 IDE 与 CLI 两套 `conversation_summaries.db`，按会话文件实际所在目录选择 `antigravity` 或 `antigravity-cli` 数据目录，避免两边会话串目录。
- 每轮 token 用量写入 `usage.jsonl`，用量汇总页新增 Antigravity 数据源。
- 修复子代理轮次时间：`startedAt` / `updatedAt` 使用事件携带的实际时间，而不是轮次开始时间。

### 移动端

- 新增会话审查弹窗与结果面板，可直接查看 Git 改动、运行结果；避开 React Compiler 对 `try/finally` 的编译回退。
- 新增 Mac Admin 入口与页面，可在手机上查看 Mac 端设备、定时任务和终端。
- Android 通知、前台服务和后台同步加固，避免重复提醒与服务启动异常。
- 会话列表、项目分组、标签页导航、拖拽排序和未读角标继续打磨；新增“全部标为已读”。
- 更新检查改为只走 Android 更新接口，界面文案改为单色品牌图标。

### Web 端

- 修复审批卡片丢失、发送按钮对比度、快捷键、断线重连和对话框交互。
- 新增用量页面与按引擎筛选。

### 服务端

- 加固 WebSocket 消息处理、流取消与清理、服务优雅退出。
- 新增会话搜索、附件上传、Git 审查、文件预览、线程资产与结果读取等接口。

### 构建与分发

- 新增统一分发包脚本，产出包含 Mac 服务、Web 资源、Android APK、客户端源码和许可清单的 `MobileLink-complete-arm64.tar.gz`。
- Android 构建固定 JDK 17，限制 Gradle / Kotlin 内存，新增 `android:debug`、`android:release`、`android:stop` 脚本；日常迭代使用增量构建。
- 补充 Android 真机验证与构建资源规范。

### 维护

- 拆分 Mac 服务的连接层：`scripts/t3-connection.mjs` 只保留装配逻辑，认证、用量、Codex 模型、线程视图、多引擎目录、线程 HTTP 路由和 RPC 分别拆到 `scripts/native-host/`。
- 新增 `scripts/chat-bridge-core.mjs`，统一 Claude Code 与 Antigravity 的会话存储、队列投递、分页快照和通用命令处理，减少两套桥接的重复实现。

### 修复

- 本地直接访问 `http://localhost` 或 `127.0.0.1` 时不再被写死的 `PUBLIC_ORIGIN` 拦截；未配置时按请求同源校验。
- Web 用量页补上 Antigravity 数据源。
- Antigravity 模型列表可在客户端刷新时重新探测，不需要重启 Mac 服务。
- Codex CLI 路径改为依次查找环境变量、托管目录、`PATH` 和 ChatGPT 桌面端，不再写死应用路径。
- 打包脚本自动探测 Android Build-Tools 版本，也支持通过 `MOBILELINK_BUILD_TOOLS_VERSION` 指定。
- 文件树允许浏览工作区内的符号链接目录，同时继续拒绝 `.git` 和工作区外目标。
- 用量记录对未知数据源做保护，避免缺少记录时中断汇总。
- 会话摘要数据库合并后按更新时间保留较新的一条。
