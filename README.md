<div align="center">
  <img src="docs/showcase/icon.png" width="84" height="84" alt="">
  <h1>MobileLink</h1>
  <p><strong>MobileLink 把 Mac 上多个开发 Agent 的会话、消息和待办队列放到手机上。</strong></p>
  <p><strong>简体中文</strong> · <a href="README.en.md" lang="en">English</a></p>
  <p>
    <a href="https://github.com/daetz-coder/MobileLink/releases/latest"><img alt="最新版本" src="https://img.shields.io/github/v/release/daetz-coder/MobileLink?labelColor=263d33"></a>
    <a href="#快速开始"><img alt="Mac 桥接服务" src="https://img.shields.io/badge/Host-macOS-dde8da?labelColor=263d33"></a>
    <a href="#统一分发"><img alt="Android ARM64 测试 APK" src="https://img.shields.io/badge/Android-ARM64-dde8da?labelColor=263d33"></a>
    <a href="#统一分发"><img alt="iOS 源码构建" src="https://img.shields.io/badge/iOS-%E6%BA%90%E7%A0%81%E6%9E%84%E5%BB%BA-e7e9e3?labelColor=263d33"></a>
  </p>
  <p>
    <a href="#引擎支持"><img alt="Codex 桌面会话" src="https://img.shields.io/badge/Codex-%E6%A1%8C%E9%9D%A2%E4%BC%9A%E8%AF%9D-dde8da?labelColor=263d33"></a>
    <a href="docs/setup.md#claude-code-原生对话"><img alt="Claude Code 开发版" src="https://img.shields.io/badge/Claude%20Code-%E5%BC%80%E5%8F%91%E7%89%88-e8d9c8?labelColor=54463a"></a>
    <a href="#引擎支持"><img alt="Codex 与 Claude Code 会话" src="https://img.shields.io/badge/Codex%20%26%20Claude-%E4%BC%9A%E8%AF%9D-dce7ee?labelColor=334a60"></a>
    <a href="docs/setup.md#手机连接同一台-mac"><img alt="在自己的 Mac 上运行" src="https://img.shields.io/badge/Bridge-%E8%87%AA%E6%89%98%E7%AE%A1-dde8da?labelColor=263d33"></a>
  </p>
  <p>
    <a href="docs/showcase/tour/tour.mp4"><img alt="55.5 秒操作演示" src="https://img.shields.io/badge/Demo-55.5s-dde8da?labelColor=263d33"></a>
    <a href="LICENSE"><img alt="MobileLink 采用 MIT" src="https://img.shields.io/badge/MobileLink-MIT-e8d9c8?labelColor=54463a"></a>
    <a href="#开源许可与第三方声明"><img alt="T3 Code 上游代码采用 MIT" src="https://img.shields.io/badge/T3%20Code%20%E4%B8%8A%E6%B8%B8-MIT-e7e9e3?labelColor=263d33"></a>
    <a href="#问题反馈与-pr"><img alt="问题反馈和 PR" src="https://img.shields.io/badge/Contribute-Issues%20%26%20PRs-dde8da?labelColor=263d33"></a>
  </p>
  <p><a href="docs/showcase/index.html">Product tour</a> · <a href="docs/showcase/zh.html">中文介绍</a> · <a href="#快速开始">快速开始</a> · <a href="docs/showcase/tour/tour.mp4">Watch the walkthrough</a> · <a href="docs/setup.md">连接指南</a> · <a href="https://github.com/daetz-coder/MobileLink/releases/latest">下载与安装</a></p>
</div>

[![MobileLink 产品海报。手机中显示独立演示工作区的会话列表，点击观看短片。](docs/showcase/tour/poster.png)](docs/showcase/tour/tour.mp4)

出门前，你在 Mac 上让 Codex 改代码、让 Claude Code 跑测试，路上想看谁做完了，顺便给下一条指令补个测试条件。打开 MobileLink，进同一个项目就能看进度，也能在原来的对话里接着聊。Mac 上的桥接服务负责把手机消息交给对应的 Agent，并把回复和状态送回手机。

[快速开始](#快速开始) · [引擎支持](#引擎支持) · [统一分发](#统一分发) · [问题反馈与 PR](#问题反馈与-pr) · [开源许可](#开源许可与第三方声明) · [致谢](#相关项目与致谢)

## 我们做 MobileLink，就是为了解决这几种情况

1. **一个项目用了好几个 Agent**，打开同一个项目页，就能看 Codex、Claude Code 和 Antigravity 各自的进度。
2. **Mac 上聊到一半**，出门后打开手机里的原对话，就能接着说。
3. **上一条还在跑**，下一条可以先排上，Mac 上已经排好的 Codex 指令也能在执行前从手机修改或撤回。
4. **任务做完了**，手机上可以看代码改动和记录到的测试结果，也能带着分支、改动和测试记录交给另一个 Agent 复核。
5. **想知道任务跑到哪了**，打开会话就能看消息有没有送到、队列里还有几条、工具输出了什么，以及有几个子代理在跑。
6. **配好推送后**，有审批、提问或失败时手机会提醒，特别在意的任务还可以单独关注完成通知。[任务通知配置](docs/setup.md#锁屏任务通知)
7. **手机用配对码连接自己的 Mac**，免注册，也不用另外配置模型代理，可选局域网 HTTPS、Tailscale 私网、云服务器中转或 SSH 隧道。[连接方式](docs/setup.md#手机连接同一台-mac)
8. **想知道用了多少**，可以按 Agent 查 Token 用量和历史，服务商提供额度数据时还能看剩余量和重置时间。[用量统计](docs/setup.md#用量统计)
9. **手机锁屏后**，只要 Mac 保持唤醒、在线，任务就会在 Mac 上继续跑。
10. **Android 提供 ARM64 测试 APK**，iPhone 目前可以通过 Xcode 从源码构建。[安装与构建](#统一分发)

上述用法和截图来自开发构建。Claude Code 的原生接入、任务推送和用量统计需要配套的新版 Mac 桥接服务和手机 App。桥接包、APK 和源码归档由维护者在本地运行 `npm run distribution` 构建后上传到 GitHub Releases；仓库内的 Actions 工作流默认停用。

## Android 真机截图

前三张是 Android 真机上的三个主界面。Riley 和 Tidebook 是虚构的演示用户和项目。

| Chats | Recent | Settings |
| --- | --- | --- |
| <a href="docs/showcase/privacy-demo/01-project-agents.png"><img src="docs/showcase/privacy-demo/01-project-agents.png" width="235" alt="Chats showing three agents in the Tidebook project"></a> | <a href="docs/showcase/privacy-demo/04-task-status.png"><img src="docs/showcase/privacy-demo/04-task-status.png" width="235" alt="Recent showing approvals, failures, and work ready for review"></a> | <a href="docs/showcase/privacy-demo/11-settings.png"><img src="docs/showcase/privacy-demo/11-settings.png" width="235" alt="Settings showing the demo Mac, connection management, and usage"></a> |

[继续原对话](docs/showcase/privacy-demo/02-resume-conversation.png) · [编辑队列](docs/showcase/privacy-demo/03-edit-queue.png) · [连接方式](docs/showcase/privacy-demo/08-connection-options.png) · [查看代码差异](docs/showcase/privacy-demo/09-code-diff.png) · [交给另一个 Agent 复核](docs/showcase/privacy-demo/10-result-review.png) · [iOS 模拟器用量页](docs/showcase/privacy-demo/06-usage-history.png)

## 快速开始

下面用 **Android ARM64 手机、Mac 和 Tailscale 私网** 接续第一条 Codex 会话。Mac 需要 Node.js 24 和已登录的 Codex 桌面共享后台（从源码安装时才需要 npm）。先让两台设备加入同一个 Tailscale 私网，并启用 MagicDNS 和 HTTPS。其他连接方式见[配置指南](docs/setup.md#手机连接同一台-mac)。

1. **准备客户端和服务端。** 从 [GitHub Releases](https://github.com/daetz-coder/MobileLink/releases/latest) 下载最新版本；如果还没有发布版本，可按[统一分发](#统一分发)在本地构建。下载 `MobileLink-bridge-macos.tar.gz` 和 `MobileLink-android-arm64.apk`：手机上安装 APK，Mac 上解开桥接包并进入解出的 `MobileLink/`。从源码开始时，在仓库根目录执行 `npm run deps`。

2. **启动 Mac 桥接服务。** 推荐一键安装，脚本会下载最新桥接包、校验 SHA256 并注册登录服务：

   ```sh
   curl -fsSL https://github.com/daetz-coder/MobileLink/releases/latest/download/install.sh | bash
   ```

   离线使用或想先检查脚本时，下载 `MobileLink-bridge-macos.tar.gz`，解压后运行 `bash install-mac.sh`；从源码安装时执行 `bash tools/install-mac.sh`。

   服务默认监听 `127.0.0.1:3773`。可通过局域网 HTTPS、Tailscale 或 SSH 反向代理访问该地址，具体连接方式见 [手机连接同一台 Mac](docs/setup.md#手机连接同一台-mac)。保持 Mac 登录、唤醒并在线。

3. **配对并打开原会话。** 在手机「设置 → 管理环境」点右上角 **＋**，按所用的连接方式填写地址和 Mac 上 `~/.mobilelink/pairing-key`（旧版为 `~/.mobilecodex/pairing-key`） 文件里的配对码。配对码授予桌面会话控制权限，只在自己控制的地址使用。回到「聊天」，展开熟悉的项目，看到桌面上的最近一条消息就说明已经连通。

首次配对后，可在「管理环境」为同一台 Mac 添加备用线路、查看当前线路或调整优先级。停止、重启、查看日志和卸载见[配置指南](docs/setup.md#停止重启与卸载)。[Tailscale 与 SSH 配置](docs/setup.md#手机连接同一台-mac)

## 引擎支持

下表对应包含四种引擎适配的开发构建。

| Mac 上的引擎 | 手机上可以做什么 | 使用条件 |
| --- | --- | --- |
| Codex | 读历史和工具输出、在已有会话发送文本或附件、停止当前轮，编辑或撤回桌面已排队的指令 | 连接桌面共享后台。旧版设置中保存的队列只读；编辑已发送消息会追加更正并保留原文 |
| Claude Code | 读取本地历史、续聊并发送附件、处理交互审批、停止当前轮，编辑或撤回待处理文本 | Mac 已配置 Claude Code；手机轮次默认完全访问，可在对话设置里切换监督、自动接受编辑或自动 |
| Antigravity | 读取历史、新建或续聊、切换模型与推理强度、处理工具审批并查看用量 | Mac 已安装并登录 Antigravity |
| Gemini Desktop | 后台无抢焦点收发文本/附件、导入与增量同步桌面对话、队列插队、切换模型与查看额度 | Mac 已安装并登录 Gemini.app、授予辅助功能权限，保持窗口未最小化。[Gemini Desktop 说明](docs/gemini-desktop.md) |

Mac 桥接服务默认监听 `127.0.0.1:3773`，分别连接 Codex 桌面共享 socket、Claude Code CLI、Antigravity 与 Gemini Desktop。手机订阅项目与会话更新；打开消息中的文件链接时，服务只读取该会话工作区内的文件。[引擎配对与连接说明](docs/setup.md)

## 统一分发

稳定版本从 [GitHub Releases](https://github.com/daetz-coder/MobileLink/releases/latest) 下载。维护者在本地运行 `npm run distribution` 生成桥接包、APK、`SHA256SUMS` 和源码归档，再上传到 GitHub Releases；仓库内的发布与测试工作流默认停用，需要时可手动启用。

| 你需要什么 | 对应交付物 |
| --- | --- |
| 在一台新 Mac 和一部 Android 手机上使用 | Mac 端运行 `install.sh` 一键安装，或下载 `MobileLink-bridge-macos.tar.gz` 离线安装；手机安装 `MobileLink-android-arm64.apk` |
| 已有 Mac 服务，只更新 Android | `MobileLink-android-arm64.apk` 与 `SHA256SUMS` |
| 在 iPhone 上使用 | 通过 Xcode 和自己的 Apple 签名配置构建 iOS 源码；iOS 真机安装与运行仍待验证 |
| 审计、离线构建或合规归档 | `MobileLink-source.tar.gz`，含完整源码、锁文件、许可清单和 APK |

在仓库根目录运行：

```sh
npm run deps
npm run distribution
```

产物位于 `output/`：`MobileLink-bridge-macos.tar.gz`（单文件桥接服务，目标机无需 npm install）、`MobileLink-android-arm64.apk`、`SHA256SUMS`、`MobileLink-source.tar.gz`，以及供一键安装和卸载使用的 `install.sh`、`uninstall-mac.sh`。生成 APK 需准备 Python 3.9+、JDK 17、Android SDK（含 Build Tools 37.0.0），设置 `JAVA_HOME` 和 `ANDROID_HOME`，并使用[移动工作区指定的 Node 和 pnpm 版本](upstream/t3code/package.json)。只更新桥接包时运行 `npm run bridge:dist`，不需要 Android 工具链。在包含这些文件的目录运行 `shasum -a 256 -c SHA256SUMS` 可同时校验桥接包、APK 和源码归档。仓库内的 Actions 工作流默认停用，需要时可手动启用。[原生客户端开发说明](upstream/t3code/apps/mobile/README.md)

## 开发与验证

| 代码入口 | 负责什么 |
| --- | --- |
| [bridge/](bridge/)（入口 [server.mjs](bridge/server.mjs)） | Mac 端配对、引擎适配、会话订阅和桌面队列 |
| [upstream/t3code/apps/mobile/](upstream/t3code/apps/mobile/) | Android 与 iOS 原生客户端 |
| `tools/distribution/` | 组装桥接包、APK 与源码归档，生成许可清单并校验 APK |

验证 Mac 服务：

```sh
npm ci
npm test
```

本地服务用 `npm start` 启动；服务位于反向代理之后时，将 `PUBLIC_ORIGIN` 设为实际访问来源。

桥接服务默认按直连地址限流。只有本机 HTTP 代理会覆盖或追加真实客户端地址到 `X-Forwarded-For`，且外部流量只能经过该代理时，才设置 `MOBILELINK_TRUST_LOOPBACK_PROXY=1`（兼容旧名 `MOBILECODEX_TRUST_LOOPBACK_PROXY`）。

原生客户端使用独立工作区：

```sh
cd upstream/t3code
pnpm install --frozen-lockfile --child-concurrency=2 --network-concurrency=4
cd apps/mobile
pnpm test
pnpm exec effect-tsgo tsrs --noEmit --noUnusedLocals --noUnusedParameters
```

Android 调试使用 USB 真机，先用 `adb devices -l` 确认设备在线且已授权，再用 `adb -s <真机序列号>` 指定设备。[项目验证规范](AGENTS.md)

## 问题反馈与 PR

- **遇到问题**可以提 Issue，写清 App 版本、手机和 macOS 版本、用的是哪个 Agent 和哪条连接线路，再附上复现步骤、预期结果和实际表现，截图和日志请先遮掉配对码、令牌和私人对话。[提交 Issue](https://github.com/daetz-coder/MobileLink/issues/new)
- **有功能建议**可以说说你在哪个场景卡住了、现在怎么绕过去、希望在手机上怎么完成，方便评估要改哪一步。[查看已有讨论与反馈](https://github.com/daetz-coder/MobileLink/issues)
- **提交 PR**时说明解决了什么、影响哪些客户端、怎么验证，有相关 Issue 就附上链接，界面改动可以附脱敏截图或短录屏。Mac 服务改动可跑 `npm test`，移动端改动请按上面的开发说明记录验证结果。[开发与验证](#开发与验证) · [查看 Pull Requests](https://github.com/daetz-coder/MobileLink/pulls)

## 开源许可与第三方声明

| 内容 | 许可说明 |
| --- | --- |
| T3 Code 上游代码 | 采用 MIT，复用及再分发时保留适用的版权声明和许可文本，名称和标识适用上游商标政策。[MIT 许可原文](upstream/t3code/LICENSE) · [商标政策](upstream/t3code/TRADEMARK.md) |
| MobileLink 原创部分 | 采用 MIT，复用和再分发时保留版权与许可声明。[LICENSE](LICENSE) · [原创部分与来源说明](THIRD-PARTY-NOTICES.md#外部集成与原创部分) |
| 第三方依赖、字体、图标和 SDK | 按各自的许可、署名要求或服务条款使用，原文和来源随相应交付物保留。[第三方许可清单](THIRD-PARTY-NOTICES.md) |

## 相关项目与致谢

- 感谢 **T3 Tools 和 T3 Code 社区**提供原生客户端、会话与连接运行时、WorkLog 和 Markdown 样式，MobileLink 在这个基础上独立维护手机端和 Mac 桥接服务。[上游源码基线](https://github.com/pingdotgg/t3code/tree/4c89cd59b3faef4d5a1038cbeb0329e4e142793e) · [MobileLink 桌面队列实现](bridge/desktop-queue.cjs)
- 感谢 **Codex、Claude Code 和 Antigravity** 提供 Mac 上的开发工具，也感谢 **Tailscale** 为自建连接提供支持。[外部集成说明](THIRD-PARTY-NOTICES.md#外部集成与原创部分)
- **Yep Anywhere** 是同类项目参考，也关注离开桌面后如何继续开发会话。[Yep Anywhere](https://github.com/kzahel/yepanywhere#features)
- 感谢 **markdown-it、Hono、React、React Native、Expo** 和其他依赖的维护者与贡献者，为消息渲染、服务端和移动端提供了基础。[完整致谢与许可说明](THIRD-PARTY-NOTICES.md)
