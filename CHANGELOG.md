# 更新记录

按日期记录 MobileLink 的版本更新，最新条目在最上方。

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
