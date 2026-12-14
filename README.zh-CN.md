<div align="center">
  <img src="docs/showcase/icon.png" width="84" height="84" alt="MobileLink 图标">
  <h1>MobileLink</h1>
  <p><strong>在手机上接续 Mac 上的多个开发 Agent 会话、待办队列与代码审阅。</strong></p>
  <p><a href="README.md" lang="en">English</a> · <strong>简体中文</strong></p>
  <p>
    <a href="https://github.com/daetz-coder/MobileLink/releases/latest"><img alt="最新版本" src="https://img.shields.io/github/v/release/daetz-coder/MobileLink?labelColor=263d33"></a>
    <a href="#快速开始"><img alt="Mac 宿主环境" src="https://img.shields.io/badge/Host-macOS%20%7C%20Node%2022.15%2B-dde8da?labelColor=263d33"></a>
    <a href="#快速开始"><img alt="移动端" src="https://img.shields.io/badge/Mobile-Android%20APK%20%7C%20iOS%20%E6%BA%90%E7%A0%81-dde8da?labelColor=263d33"></a>
    <a href="LICENSE"><img alt="MIT 许可" src="https://img.shields.io/badge/License-MIT-e8d9c8?labelColor=54463a"></a>
    <a href="#参与贡献"><img alt="问题反馈与 PR" src="https://img.shields.io/badge/Contribute-Issues%20%26%20PRs-dce7ee?labelColor=334a60"></a>
  </p>
  <p>
    <a href="#快速开始">快速开始</a> ·
    <a href="#工作原理">工作原理</a> ·
    <a href="#支持引擎">支持引擎</a> ·
    <a href="docs/setup.md">配置指南</a> ·
    <a href="docs/index.html">项目主页</a>
  </p>
</div>

MobileLink 将 Mac 本地的多个开发 Agent 桥接到原生手机客户端。源码、模型登录态与工具执行全部保留在你的 Mac 上；手机通过你可控的加密链路直连 Mac，随时查看进度、编辑排队指令、处理审批并审阅代码差异。

## 界面预览

| 会话列表（Chats） | 最近任务（Recent） | 设置（Settings） |
| --- | --- | --- |
| <a href="docs/showcase/screenshots/01-chats.png"><img src="docs/showcase/screenshots/01-chats.png" width="240" alt="聊天页展示多个项目与 Agent 会话"></a> | <a href="docs/showcase/screenshots/02-recent.png"><img src="docs/showcase/screenshots/02-recent.png" width="240" alt="最近页展示运行中与待验收任务"></a> | <a href="docs/showcase/screenshots/03-settings.png"><img src="docs/showcase/screenshots/03-settings.png" width="240" alt="设置页展示已配对的 Mac 与功能入口"></a> |

## 核心特性

- **多引擎统一视图**：在同一个项目下并排查看 **Codex**、**Claude Code**、**Antigravity** 与 **Gemini Desktop** 的会话进度、活跃子代理数与排队状态。
- **无缝接续与队列管理**：在手机上打开 Mac 的原对话继续发送文本或图片/文件附件，并可在执行前随时修改或撤回已排队的指令。
- **交互审批与锁屏通知**：直接在手机端响应工具调用审批与提问；配好推送后，审批、失败或关注的完成任务可触达锁屏通知。
- **Git 差异审阅与跨引擎复核**：随时查看工作区的暂存、未暂存与未跟踪文件差异，并可带着分支、改动与测试记录一键交给另一个 Agent 复核。
- **Token 用量与额度统计**：按引擎查看本地 Token 消耗历史，以及服务商提供的剩余额度与重置时间。

## 工作原理

```text
+-----------------------+       HTTPS / Tailscale /       +---------------------------------+
|   MobileLink 客户端    | <----  云服务器中转 / SSH  ----> |  Mac 桥接服务 (127.0.0.1:3773)   |
|  (Android / iOS App)  |         加密隧道 + 配对码        |  LaunchAgent · Node.js 22.15+   |
+-----------------------+                                 +----------------+----------------+
                                                                           |
                          +--------------------+--------------------+------+-------------+
                          v                    v                    v                    v
                    +-----------+       +-------------+      +-------------+      +--------------+
                    |   Codex   |       | Claude Code |      | Antigravity |      |Gemini Desktop|
                    |  共享后台  |       | CLI / 收件箱 |      |  IDE / CLI  |      |  macOS 辅助功能|
                    +-----------+       +-------------+      +-------------+      +--------------+
```

- **仅绑定本地回环**：Mac 桥接服务只监听 `127.0.0.1:3773`，通过本地配对码（`~/.mobilelink/pairing-key`）鉴权，不依赖第三方托管账号。
- **工作区边界隔离**：文件预览与 Git 差异仅限当前会话所属的工作区目录。

## 支持引擎

| Mac 上的引擎 | 手机端能力 | 使用条件 |
| --- | --- | --- |
| **Codex** | 读取历史与工具输出、发送文本/附件、停止当前轮、编辑或撤回桌面已排队指令 | 已登录的 Codex 桌面共享后台 |
| **Claude Code** | 读取本地历史、实时续聊桌面/终端会话并附带文件、处理交互审批、切换权限模式 | Mac 已安装并配置 Claude Code |
| **Antigravity** | 读取 IDE 与 CLI 双目录历史、新建或续聊、切换模型与推理强度、工具审批与用量查看 | Mac 已安装并登录 Antigravity |
| **Gemini Desktop** | 后台无抢焦点收发文本/附件、按挂载文件夹同步侧栏会话、队列插队、切换模型与审批转发 | Mac 已登录 Gemini.app、授予辅助功能权限且窗口未最小化（[详细说明](docs/gemini-desktop.md)） |

## 快速开始

**环境要求**：Mac 需安装 **Node.js 22.15+**（推荐 Node 24）；手机端可使用 Android ARM64 设备（或通过 Xcode 构建 iOS 源码）。

1. **安装 Mac 桥接服务**

   ```sh
   curl -fsSL https://github.com/daetz-coder/MobileLink/releases/latest/download/install.sh | bash
   ```

   脚本会自动下载 `MobileLink-bridge-macos.tar.gz`、校验 SHA-256 并注册 `com.mobilelink.bridge` 服务（监听 `127.0.0.1:3773`）。
   *（如需离线或源码安装，可解压安装包后运行 `bash install-mac.sh`，或在仓库根目录运行 `bash tools/install-mac.sh`。）*

2. **安装手机客户端**

   从 [GitHub Releases](https://github.com/daetz-coder/MobileLink/releases/latest) 下载 `MobileLink-android-arm64.apk` 安装到 Android 手机；iOS 用户可从 `upstream/t3code/apps/mobile` 使用 Xcode 自行签名构建。

3. **配对连接**

   在手机 App 打开「**设置 → 管理环境 → ＋**」，填写你的连接地址（局域网 HTTPS、Tailscale Serve、云服务器中转或 SSH 隧道），并输入 Mac 上 `~/.mobilelink/pairing-key` 中的配对码即可使用。

关于 Tailscale Serve、反向代理、锁屏通知、服务重启/卸载以及常见问题排查，请查阅 [配置与运维指南](docs/setup.md)。

## 开发与构建

| 目录 | 职责 |
| --- | --- |
| [`bridge/`](bridge/)（入口 [`server.mjs`](bridge/server.mjs)） | Mac 端配对鉴权、四引擎适配、会话同步与桌面队列 |
| [`upstream/t3code/apps/mobile/`](upstream/t3code/apps/mobile/) | React Native / Expo 移动端（Android 与 iOS） |
| [`tools/`](tools/) | 安装卸载脚本、资源限流与统一打包脚本 |

### Mac 桥接开发

```sh
npm ci
npm test      # 运行桥接单元测试
npm start     # 启动本地开发服务（若经反向代理访问请设置 PUBLIC_ORIGIN）
```

仅重新打包 macOS 桥接包（`output/MobileLink-bridge-macos.tar.gz`）：

```sh
npm run bridge:dist
```

构建完整发行产物（桥接包、Android ARM64 APK、`SHA256SUMS` 与源码归档，需 Python 3.9+、JDK 17 与 Android SDK）：

```sh
npm run deps
npm run distribution
```

### 移动端开发

```sh
cd upstream/t3code
corepack pnpm install --frozen-lockfile --child-concurrency=2 --network-concurrency=4
cd apps/mobile
corepack pnpm test
corepack pnpm exec effect-tsgo tsrs --noEmit --noUnusedLocals --noUnusedParameters
```

Android 真机调试请通过 USB 直连，先运行 `adb devices -l` 确认设备在线，再使用 `adb -s <设备序列号>` 指定调试目标。

## 参与贡献

- **反馈问题**：前往 [Issues](https://github.com/daetz-coder/MobileLink/issues/new) 附上 App 版本、手机与 macOS 版本、所用引擎、连接线路、复现步骤及脱敏日志。
- **提交代码**：在 [Pull Requests](https://github.com/daetz-coder/MobileLink/pulls) 说明改动动机、影响范围与验证结果（桥接改动附 `npm test` 结果，移动端附测试与类型检查结果）。

## 开源许可与致谢

| 内容 | 许可协议 |
| --- | --- |
| MobileLink 原创代码 | [MIT License](LICENSE) |
| 上游 T3 Code | [MIT License](upstream/t3code/LICENSE) · [商标政策](upstream/t3code/TRADEMARK.md) |
| 第三方依赖与 SDK | 详见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) |

- 感谢 **T3 Tools** 与 **T3 Code** 社区提供移动端运行时、WorkLog 与 Markdown 渲染基础（[上游源码基线](https://github.com/pingdotgg/t3code/tree/4c89cd59b3faef4d5a1038cbeb0329e4e142793e)）。
- 感谢 **Codex**、**Claude Code**、**Antigravity**、**Gemini** 与 **Tailscale** 提供底层开发工具与私网连接能力。
- 设计参考了 [Yep Anywhere](https://github.com/kzahel/yepanywhere#features)，并基于 **Hono**、**React Native**、**Expo** 与 **markdown-it** 构建。
