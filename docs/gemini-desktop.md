# Gemini Desktop 接入

手机通过现有 native-host RPC 访问 `gemini:UUID`。项目仅用于归档。Node 保存消息、队列和桌面绑定，用 stdin 传输提示词，Swift 通过 NDJSON 返回状态和完整文本快照。仅在已登录、未锁屏、窗口可访问时运行。

1. P0 验证 AX 控件、草稿保护、发送、停止和结果归属。禁止激活应用和全局键盘事件；缺少滚到底部按钮时改用垂直 `AXScrollBar`（`AXValue = 1.0`）兜底。
2. P1 使用 `chat-bridge-core` 的会话存储、分页、队列与 `promote-to-steer` 插队中断。提交状态不明时暂停，禁止自动重发。
3. P2 接入服务发现、目录、RPC 与手机文本/附件聊天。旧桥接不显示新入口。
4. P3 所有会话共享单窗口，切换至完成期间互斥。中断只针对当前任务。
5. P4 仅按可验证的桌面标识绑定，历史可见范围与本地记录分开，支持按需从手机端增量同步桌面对话新增记录。
6. P5 支持独立副屏或可选自动虚拟显示器隔离、按请求切换模型，以及将已暴露的用量额度接入 MobileLink 用量页。

验收覆盖前台焦点、剪贴板并发修改、同名会话、连续三轮、用户手动切换、进程退出、重复请求和 USB 真机。

## 使用

在 Mac 安装 Gemini.app、登录并展开侧栏。保持一个未最小化的主窗口，Mac 处于解锁状态。桥接服务首次使用时需要 Xcode Command Line Tools 的 `swiftc`（启用自动虚拟显示器时还会使用 `/usr/bin/clang`）。在「系统设置 → 隐私与安全性 → 辅助功能」中允许实际运行的桥接进程；终端、Codex 和 LaunchAgent 的授权可能不同，可在对应运行环境执行以下命令检查权限：

```sh
~/.mobilelink/gemini/gemini-mac-ax probe
```

手机选择项目 → 新建任务 → Gemini Desktop。默认开启新会话；点「桌面对话」可按 ID 末八位区分同名会话，留空消息可仅导入历史。已绑定的对话在手机端聊天页顶部提供「同步桌面历史」按钮（`POST /api/mobilecodex/threads/:threadId/gemini-sync`），可将 Mac 端新增的可见问答增量合并到手机会话而不重复。发送消息时支持附加文件与图片路径，排队中的消息支持插队（`promote-to-steer`）中断当前生成并立即发送。请勿在生成期间手动切换桌面对话；出现提交状态不明时先查看 Mac，必要时同步或重新导入。

生成期间桥接会采样每条回复开头的可折叠状态行（思考摘要，如「正在深入思考」）以及其下的计划/活动步骤，通过 `status` 事件投影为手机端的思考与工具条目；轮次结束、失败或中断时这些条目会同步转为对应状态。排查桌面结构时可运行只读的 `dump-tree`（输出窗口 AX 节点 NDJSON，`MOBILELINK_GEMINI_DUMP_LIMIT` 限制节点数）或 `status`（只输出当前思考摘要与步骤），两者都不获取发送锁、不点击控件。

目录刷新时桥接会扫描侧栏中尚未识别、且疑似挂载了文件夹的 Gemini 会话（`scan` 命令，受发送锁和 30 秒节流保护，生成期间跳过）：只保留工作区文件夹能按全路径或目录名匹配到手机端项目根目录的对话，并按侧栏顺序建档；未挂载文件夹或目录未注册的对话不会出现在手机上，空文件夹结果缓存 5 分钟。首次打开自动建档的会话时会拉取一次桌面历史，之后可用顶部「同步桌面历史」增量更新。

默认直接读取 AX 静态文字和原生代码控件的 Markdown，不访问剪贴板。富文本样式可能丢失。可选设置 `MOBILELINK_GEMINI_COPY_MARKDOWN=1`，对非代码回复尝试点击复制并与当前回答核对；助手会先过滤瞬态/承诺类型（如 `dyn.*`）快照剪贴板多 UTI 数据并在复制后多级回退恢复，但系统剪贴板不支持严格原子恢复，仍建议按需开启。

## 可选设置

- `MOBILELINK_GEMINI_DISPLAY`：指定已存在的独立物理或虚拟副屏全名。发送和导入前尝试移动窗口，屏幕缺失、同名、镜像或窗口越界时拒绝操作。
- `MOBILELINK_GEMINI_VIRTUAL_DISPLAY=1`：在未设置 `MOBILELINK_GEMINI_DISPLAY` 时，由桥接服务编译并托管 `bridge/gemini-vdisplay.m`（基于 macOS `CGVirtualDisplay` 创建 `1600×1000` 的 `MobileLink Gemini` 离屏虚拟显示器），并在桥接退出或 stdin 关闭时自动销毁。
- `MOBILELINK_GEMINI_MODEL`：指定默认模型（Mac 模型菜单中的精确名称）。手机端也支持在会话内切换模型，并随单次发送请求透传给 Swift 助手。
- `MOBILELINK_GEMINI_MODELS`：逗号分隔的自定义可选模型列表；未设置时自动汇总桌面实时探测到的模型与默认模型。
- `MOBILELINK_GEMINI_ALLOW_MAIN_DISPLAY_MODEL=1`：默认仅在配置了隔离副屏（含自动虚拟显示器）时允许通过 `AXMenuItem` 切换模型；设为 `1` 可显式允许在主屏切换模型。
- 用量额度：当 Mac 已打开 Gemini 用量设置并暴露百分比数据时，桥接服务会自动读取并汇总到 MobileLink「设置 → 用量」页的 **Gemini Desktop** 卡片，不会主动打开系统菜单。

Swift 助手（`gemini-mac-ax`）与可选虚拟显示器助手（`gemini-vdisplay`）位于状态目录 `gemini/`，会话位于 `gemini/sessions/`。服务升级后按源码摘要自动重新编译。重复请求按消息 ID 去重；无法确认已提交任务时暂停队列，已发送的消息不会自动重试。
