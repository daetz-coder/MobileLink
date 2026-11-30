# MobileLink

**用手机接着处理 Mac 上的开发会话。** 离开桌前时，Codex 可以继续跑测试。打开手机上的同一个项目，就能查看工具输出、补充测试条件，或把排在下一条的指令改掉。项目文件、会话和执行环境仍在自己的 Mac 上。

[同类项目对比](#同类项目对比) · [快速开始](#快速开始) · [完整配置指南](docs/setup.md) · [Android 测试构建](https://github.com/daetz-coder/MobileLink/actions/workflows/android-apk.yml)

![MobileLink 产品示意图，手机上显示当前会话与一条待处理指令](docs/showcase/preview.png)

## 同类项目对比

选型时先看你想在手机上接手哪项工作。**MobileLink 最适合已经使用 Mac 桌面 Codex、希望直接操作原会话和待处理队列，同时还要查看 Claude Code 或 DeepSeek Harness 项目的开发者。**

| 方案 | 手机上接手什么 | 哪项操作最能体现差异 | 接入方式 |
| --- | --- | --- | --- |
| **MobileLink** | Mac 桌面 Codex 会话、本地 Claude Code 会话，以及已配对的 DeepSeek Harness 会话 | 在手机上修改桌面 Codex 队列里的原条目。如果桌面已经改过该条或开始执行，服务会拒绝过期修改 | 在 Mac 安装桥接服务，手机配对。可走 Tailscale、自己的 HTTPS 中转或 SSH 隧道 |
| **Happy Engineering** | Happy 工作区里的多模型任务和团队会话；原版 CLI 也可以从终端启动 Claude Code 或 Codex 会话 | 邀请同事进入同一任务，两个人都能查看进度、给同一个 agent 发指令 | 桌面和手机应用；原版 CLI 提供 `happy claude` 和 `happy codex`，移动同步使用端到端加密 |
| **CloudCLI（Claude Code UI）** | 自托管服务发现的项目与 CLI 会话，包括 Claude Code、Cursor CLI 和 Codex | 在同一个网页中打开终端、编辑文件、暂存并提交 Git 改动 | 本机运行 npm 服务后用手机浏览器访问，也可选择托管开发环境 |
| **Claude Code Remote Control** | 在本机启用 Remote Control 的 Claude Code 会话 | 在终端与手机之间交替发消息，从手机附上照片或文件，让本机 Claude Code 继续处理 | 在 Claude Code 中运行 `/remote-control`，用符合条件的 Claude 账号从官方 App 或网页连接 |

如果主要需求是多人共同指挥一个任务，Happy 的共享会话更直接。需要在手机上手动改文件、切分支和提交时，CloudCLI 的终端和 Git 界面更合适。只使用 Claude Code、尤其需要在运行中的终端和手机间来回操作时，官方 Remote Control 更贴近这个流程。MobileLink 的 Claude Code 接入要求先结束桌面正在运行的轮次，再从手机续聊。

比较依据为各项目在 **2026-11-30** 的官方说明，表中列出各自明确描述的工作流。[Happy Engineering README](https://github.com/slopus/happy#readme) · [CloudCLI README](https://github.com/siteboon/claudecodeui#readme) · [Anthropic Remote Control 文档](https://code.claude.com/docs/en/remote-control)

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
