<div align="center">
  <img src="docs/showcase/icon.png" width="84" height="84" alt="">
  <h1>MobileLink</h1>
  <p><strong>MobileLink 把 Mac 上多个开发 Agent 的会话、消息和待办队列放到手机上。</strong></p>
  <p><a href="https://github.com/daetz-coder/MobileLink/actions/workflows/android-apk.yml"><img alt="Android 构建状态" src="https://github.com/daetz-coder/MobileLink/actions/workflows/android-apk.yml/badge.svg"></a> <img alt="服务端 macOS" src="https://img.shields.io/badge/Host-macOS-202621"> <img alt="Android ARM64" src="https://img.shields.io/badge/Android-ARM64-dbe1cb?labelColor=202621"> <img alt="iOS 源码构建" src="https://img.shields.io/badge/iOS-源码构建-e9e5da?labelColor=202621"></p>
  <p><a href="https://mobilelink-workspace-tour.perfectmyrtle5.chatgpt.site">产品介绍（私有预览）</a> · <a href="#快速开始">快速开始</a> · <a href="docs/showcase/tour/tour.mp4">观看 15 秒演示</a> · <a href="docs/setup.md">连接指南</a> · <a href="https://github.com/daetz-coder/MobileLink/actions/workflows/android-apk.yml">Android 构建</a></p>
</div>

[![MobileLink 产品海报。手机中显示独立演示工作区的会话列表，点击观看短片。](docs/showcase/tour/poster.png)](docs/showcase/tour/tour.mp4)

MobileLink 由手机原生客户端和运行在自己 Mac 上的消息桥组成。手机把指令发给消息桥，消息桥交给对应的 Agent，再把回复、工具输出和任务状态送回同一段会话。

- **一个项目里看多个 Agent。** Codex、Claude Code 和 DeepSeek Harness 的会话按项目归在同一页。打开哪条会话，消息就发给对应的引擎。
- **手机端无需配置模型代理。** 使用已配置的 HTTPS 中转地址和 Mac 配对码即可收发消息，也可选择私网 HTTPS。模型登录、工具和访问模型服务所需的网络由 Mac 上的 Agent 负责。
- **安排下一条消息。** 当前轮执行期间可以排入后续指令，在执行前编辑或撤回；回到会话还能查看历史回复和工具记录。

例如，Codex 可以在 Mac 上复核星图的深色主题，Claude Code 同时整理同一项目的发布清单。在手机的项目页能看到两条任务各自的进度；打开 Claude Code 会话，就能把下一条检查要求排进它的队列。启用任务通知后，客户端在线时也能提示项目完成、失败或需要输入。

[设备与引擎](docs/showcase/tour/connections.png) · [项目与 Agent](docs/showcase/tour/sessions.png) · [消息时间线](docs/showcase/tour/conversation.png) · [编辑待发消息](docs/showcase/tour/queue.png)。图片来自 macOS 上的 iPhone 模拟器，使用当前开发工作区构建和独立演示数据。各引擎在仓库版本中的可用范围见下方支持表。

## 同类项目对比

**手机上能看到同一段历史、能给下一轮排消息、能改掉 Mac 桌面上已经排好的那条消息，是三项不同的能力。** T3 Code 和 Yep Anywhere 都支持排队。MobileLink 进一步接入 Mac 的 Codex 桌面队列，手机可以修改或撤回桌面端创建的待处理条目；如果该条已被改动或开始执行，服务会拒绝过期操作。

### 客户端与引擎

✅ 表示官方文档或实现可确认，❌ 表示当前产品范围明确不包含，🧪 表示仅有开发实现，**待核实**表示资料不足。Web 列只判断能否通过浏览器操作会话。原生列要求 iOS 和 Android 均有可用客户端，具体获取方式见最后一列。

| 方案 | 手机 Web | iOS + Android 原生 | Codex | Claude Code | 手机上的主要入口 |
| --- | :---: | :---: | :---: | :---: | --- |
| **MobileLink** | ✅ | ✅ | ✅ | 🧪 | Android 测试 APK、iOS 源码构建；旧版 Web 可操作 Codex |
| **T3 Code** | ✅ | ✅ | ✅ | ✅ | App Store、Google Play 或 Web，连接运行 agent 的 T3 服务 |
| **Yep Anywhere** | ✅ | ❌ | ✅ | ✅ | 响应式浏览器；官方说明 Android 开发中、iOS 在计划中 |
| **Farfield** | ✅ | 待核实 | ✅ | ❌ | 浏览器连接自己的后端，公开支持的引擎为 Codex 和 OpenCode |
| **Paseo** | ✅ | ✅ | ✅ | ✅ | 手机、桌面和 Web 客户端连接同一个 Paseo daemon |
| **Happy Engineering** | ✅ | ✅ | ✅ | ✅ | 原生应用或 Web 打开 Happy 工作区，也可用 Happy CLI 从终端发起会话 |
| **CloudCLI** | ✅ | ❌ | ✅ | ✅ | 自托管版用手机浏览器访问；官方将原生手机 App 列为开发中 |
| **Claude Code Remote Control** | ✅ | ✅ | ❌ | ✅ | 在本机 Claude Code 启用 Remote Control 后，通过 Claude App 或网页连接 |

MobileLink 的 Claude Code 适配目前在本地开发版本中，尚未随本文档提交到仓库。下文的 Claude Code 操作说明适用于含该适配的版本。

### 会话、队列与开发操作

前三项分别判断能否打开**从 Codex 官方桌面端发起的会话**、在任务执行时为**下一轮排消息**，以及从手机**原位修改已在 Mac 桌面 Codex 排队的条目**。最后一项专指直接连接 DeepSeek Harness 服务并操作其会话。仅能选择 DeepSeek 模型不计入该项。

| 方案 | 接续已有桌面 Codex 会话 | 下一轮消息排队 | 修改桌面 Codex 原队列项 | 原生接入 DeepSeek Harness | 其他已确认的操作 |
| --- | :---: | :---: | :---: | :---: | --- |
| **MobileLink** | ✅ | ✅ | ✅ | ✅ | 从项目列表打开 DSH 对话，编辑或撤回待处理文本；旧格式 Codex 队列只读 |
| **T3 Code** | 待核实 | ✅ | 待核实 | 待核实 | 编辑、移除 T3 服务端队列消息；为线程建 worktree、审阅 diff、提交并创建 PR |
| **Yep Anywhere** | ✅ | ✅ | 待核实 | 待核实 | 找回 CLI、VS Code 和官方桌面 App 发起的会话；手机审批、上传照片、逐行评论 diff |
| **Farfield** | ✅ | 待核实 | 待核实 | ❌ | 通过桌面 IPC 观察运行状态、中断任务，并查看 IPC 事件记录 |
| **Paseo** | 待核实 | 待核实 | 待核实 | 待核实 | 多个 agent 在独立 worktree 并行运行，手机端可用编辑器、终端和 PR 工具 |
| **Happy Engineering** | 待核实 | 待核实 | 待核实 | 待核实 | 邀请同事进入同一会话，两人都能向 agent 发指令；移动同步使用端到端加密 |
| **CloudCLI** | 待核实 | 待核实 | 待核实 | 待核实 | 浏览器里打开 shell、编辑文件、切换分支、暂存和提交 |
| **Claude Code Remote Control** | ❌ | 待核实 | ❌ | ❌ | 手机与正在运行的 Claude 终端交替发消息，支持从手机发照片或文件 |

**MobileLink 与上游 T3 Code 的关系。** MobileLink 复用了 T3 Code 原生客户端。T3 的多个客户端共享连接到同一 T3 服务的线程和队列；MobileLink 的 Mac 桥接服务则把队列请求发往 Codex 桌面后台。已经把工作放在 T3 工作区的用户，可以直接用 T3 手机端审批、排队和审阅改动。[T3 队列文档](https://github.com/pingdotgg/t3code/blob/HEAD/docs/user/composer.md) · [MobileLink 桌面队列实现](scripts/desktop-queue.cjs)

**MobileLink 与 Yep Anywhere 的重叠。** 如果桌前用官方 Codex、离开后想找回这段会话，两者都值得考虑。Yep 的浏览器客户端还能上传文件、语音输入和审阅 diff；如果需求精确到「撤回刚才在 Mac 桌面排的那条指令」，上表将这项与 Yep 已明确支持的后续消息排队分开判定。[Yep 功能说明](https://github.com/kzahel/yepanywhere#features) · [Yep 桌面集成路线图](https://github.com/kzahel/yepanywhere/blob/HEAD/docs/roadmap/codex-desktop-integration.md)

官方资料核对日期为 **2026-11-30**。以上为文档与实现对照，未做跨产品实机横测。[T3 Code](https://github.com/pingdotgg/t3code#readme) · [Yep Anywhere](https://github.com/kzahel/yepanywhere#readme) · [Farfield](https://github.com/achimala/farfield#readme) · [Paseo](https://github.com/getpaseo/paseo#readme) · [Happy Engineering](https://github.com/slopus/happy#readme) · [CloudCLI](https://github.com/siteboon/claudecodeui#readme) · [Claude Code Remote Control](https://code.claude.com/docs/en/remote-control)

## MobileLink 的引擎支持

三种引擎共用项目列表和「最近」入口。打开会话后，可执行的操作取决于 Mac 上对应的后台。

| 引擎 | 手机端操作 | 使用条件与边界 |
| --- | --- | --- |
| **Codex** | 查看历史和工具记录、补充指令、停止当前轮、编辑或撤回待处理消息 | 通过 Mac 的桌面共享 daemon 获取会话。旧版设置中保存的队列只读；修改已发送的消息会追加一条更正并保留原文 |
| **Claude Code** | 读取本地历史、继续文本对话、停止当前轮、编辑或撤回待处理文本 | Mac 需已配置 Claude Code。手机发起的轮次使用 `dontAsk` 权限模式，需要交互审批的操作会被拒绝 |
| **DeepSeek Harness** | 从同一项目列表新建或继续 DSH 对话、编辑或撤回待处理文本 | 先在 Mac 开启 Harness 局域网移动访问并配对。需要附件或审批时可打开 Harness 网页，网页访问单独配对 |

## 快速开始

以下步骤适用于 **已有 Codex 桌面共享后台的 Mac**。准备 Node.js 24 和 npm，让 Mac 保持登录、在线。如果选用 Tailscale，请先让手机和 Mac 加入同一私网，并启用 MagicDNS 和 HTTPS。

1. **安装 Mac 服务。** 在仓库根目录执行下列命令。第二条会输出这台 Mac 的私网 HTTPS 地址，包含 `8443` 端口。

   ```sh
   bash scripts/install-mac.sh
   bash scripts/serve-private.sh
   ```

2. **安装手机客户端。** Android ARM64 真机可从成功构建的 Artifacts 下载并解压 `MobileLink-Android-arm64-test`，其中的 APK 使用测试签名。iOS 通过 Xcode 构建原生客户端。[Android 构建记录](https://github.com/daetz-coder/MobileLink/actions/workflows/android-apk.yml) · [iOS 构建说明](upstream/t3code/apps/mobile/README.md)
3. **配对自己的 Mac。** 在 App 的「设置 → 环境」填写上一步输出的地址，输入该 Mac 上 `~/.mobilecodex/pairing-key` 中的配对码。此码授予桌面会话控制权限，只在自己控制的服务地址使用。
4. **确认接续成功。** 打开手机上的项目列表，选择一条熟悉的 Codex 会话，核对桌面上最近的一条消息。要接入其他引擎或配置 HTTPS 中转、SSH 隧道，见[完整配置指南](docs/setup.md)。

## 工作原理

MobileLink 是 iOS / Android 客户端，MobileCodex 是 Mac 上的桥接服务。手机通过已配对的线路向服务订阅项目和会话更新。服务默认监听 `127.0.0.1:3773`，分别连接 Codex 桌面共享 socket、Claude Code 本地 CLI 或 Harness 局域网网关。Mac 休眠或线路断开时，手机需要等主机恢复可达才能继续操作。

## 开发与验证

| 入口 | 用途 |
| --- | --- |
| [Mac 服务](server.mjs) 与[引擎适配脚本](scripts/) | 环境发现、配对、会话订阅和队列操作 |
| [原生客户端](upstream/t3code/apps/mobile/) | 基于 T3 Code 的 Expo 原生应用，提供简体中文和英文界面 |
| [浏览器客户端](web/) | 使用浏览器访问已有的 Codex 会话 |
| [配置与运维指南](docs/setup.md) | 引擎配对、网络线路、端口、原生会话往返验证 |
| [产品展示页](docs/showcase/index.html) | 下载仓库后直接用浏览器打开 |

在仓库根目录验证 Mac 服务和浏览器客户端：

```sh
npm ci
npm test
npm run build
```

开发运行使用 `npm start`。浏览器访问时，设置 `PUBLIC_ORIGIN` 为实际访问来源。移动端依赖和构建命令见[原生客户端开发说明](upstream/t3code/apps/mobile/README.md)。Android 安装与调试使用已授权的 USB 实体设备。

## 上游与许可

原生客户端基于 T3 Code 的 `4c89cd59b3faef4d5a1038cbeb0329e4e142793e` 版本。浏览器客户端复用了 T3 Code 的 WorkLog 和 Markdown 样式，并使用 markdown-it 渲染消息。相应组件的许可见 [T3 Code LICENSE](upstream/t3code/LICENSE)、[Web 端 T3 许可](web/vendor/T3-LICENSE)和 [markdown-it 许可](web/vendor/markdown-it-LICENSE)。
