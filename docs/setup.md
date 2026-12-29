# MobileLink 配置与运维指南

[返回项目首页（中文）](../README.zh-CN.md) · [English README](../README.md)

以下命令从仓库根目录执行，另有说明的除外。

## T3 Code 原生手机 App

手机 App 源码在 `upstream/t3code/apps/mobile`，移动端源码裁自上游版本 `4c89cd59b3faef4d5a1038cbeb0329e4e142793e`。手机端保留原生会话列表、时间线、编辑器和队列面板，主导航提供会话、最近和设置。新建对话时选择 Mac 上已有的项目并发送首条消息。添加环境时，填入你的公网中转、私网 HTTPS（如 Tailscale Serve）或 SSH 隧道地址，配对码从 Mac 的 `~/.mobilelink/pairing-key` 取得（旧版仍使用 `~/.mobilecodex`）。配对码仅输入 App，不写入源码或安装包。

Mac Bridge 负责环境发现、配对和 WebSocket 订阅，并将消息、权限与队列操作交给对应引擎。会话标识来自 Mac。展开已发送的用户消息，点铅笔，在编辑器里修改并发送更正。队列面板的编辑会更新原队列项，Mac 已经改动或开始执行的条目会拒绝过期编辑。历史消息分批读取。

「最近」按活动时间展示最近的 15 个会话。其中待审批、待回答或最近一轮失败的会话会出现在「需要我处理」里。在「会话」搜索可以匹配已加载项目中未归档会话的历史正文。打开会话标题栏的分支图标，可以查看当前分支、逐文件差异和工作区目录。Git 变更审阅提供暂存、未暂存和未跟踪文件的差异。

点击「最近 → 待验收」中的任务会进入对话。要查看验收详情，点击对话标题栏的分支图标，在工作区选择「成果」，即可查看最终回复、产物链接、记录到的测试命令和变更文件。浏览会话仍会标为已读，验收后可单独点击「标为已验收」。在结果页也可以选择由另一个引擎复核，发送前可编辑预填的指令，复核会话使用原会话的工作目录。

已有会话的输入框可以上传图片或文件。Codex 和 Claude Code 会收到图像输入，普通文件会附上 Mac 上的路径。已发送附件保存在桥接服务的状态目录下，供队列和历史继续使用。

原生 App 提供简体中文和英文。连接 Mac 时使用该 Mac 的配对码。

推荐一键安装：

```sh
curl -fsSL https://github.com/daetz-coder/MobileLink/releases/latest/download/install.sh | bash
```

离线使用或想先检查脚本时，解压 `MobileLink-bridge-macos.tar.gz` 后运行 `bash install-mac.sh`。从源码安装使用 `bash tools/install-mac.sh`。原生客户端的构建命令在 `upstream/t3code/apps/mobile/README.md`。从仓库根目录执行 `npm run deps` 后，可从 `upstream/t3code/apps/mobile` 执行 `APP_VARIANT=development corepack pnpm exec expo run:ios`。这套工程需要原生开发客户端。

安装移动端依赖后，设置 `CHECK_HOST` 为已部署服务地址，运行 `node upstream/t3code/apps/mobile/scripts/check-mobilecodex-host.mjs` 可验证 T3 原版数据格式和分页。运行 `node tools/native-roundtrip.mjs` 会创建临时目录和隔离的桌面会话，验证追加更正、编辑队列及版本冲突，并归档该测试会话。

## 模型与权限

**从 2.6.0 或更早版本升级到 2.6.5** 时，等正在执行的任务结束，先更新 Mac Bridge，再覆盖安装手机 App。保留原有配对和状态目录。新建页只有在 Bridge 声明支持权限设置后才显示「运行环境」。如果看不到该选项，先确认手机连接的是已更新的 Mac，重新连接后再打开新建页。

1. 在「会话」点项目右侧的新建按钮，选择 Codex、Claude Code 或 Antigravity。
2. 打开「运行环境」（Runtime）选择权限。首次使用陌生项目时建议选择「需审批」。Codex 和 Claude Code 可选「默认」沿用 Mac 设置，**默认不保证每次都询问**。
3. 选择「模型」，再从该模型支持的档位中选择推理强度。部分模型不提供推理强度。切换引擎会清空之前的选择。
4. 已有对话可在对话设置中切换权限。新设置用于后续轮次，不改变正在执行的操作。没有单独指定权限的排队消息会沿用投递时的会话设置。

| 手机选项 | Codex | Claude Code | Antigravity 的 ACP 工具请求 |
| --- | --- | --- | --- |
| 需审批 · Supervised | 只读沙箱，提权请求交给用户 | `manual` | 将审批请求交给手机 |
| 自动接受编辑 · Auto-accept edits | 允许写入工作区，越界请求交给用户 | `acceptEdits` | 自动批准读取和编辑 |
| 自动 · Auto | 允许写入工作区，由自动审查器处理提权请求 | `auto` | 自动批准非执行类请求，执行命令仍询问 |
| 完全访问 · Full access | 关闭沙箱，不请求审批 | `bypassPermissions` | 跳过工具权限提示 |

各引擎仍受本机及组织策略约束。**完全访问允许 Agent 在 Mac 上修改文件、运行命令而无需逐次确认。** 只在信任项目和指令时使用。Gemini Desktop 的[桌面审批与锁屏续聊](gemini-desktop.md)另有设置。

### Codex

Bridge 优先使用桌面实时设置，并只读查询本机索引以显示历史会话的沙箱范围。历史索引不包含审批人，单凭索引无法区分「自动」和「自动接受编辑」。如需指定审批人，在对话中明确选择一次权限模式。

### Claude Code

Bridge 通过 Mac 上的 Claude Code CLI 续聊，从 `~/.claude/projects` 读取历史。自定义目录或可执行文件可设置 `CLAUDE_CONFIG_DIR` 或 `MOBILELINK_CLAUDE_BIN`（兼容 `MOBILECODEX_CLAUDE_BIN`）。手机可使用本机 CLI 提供的模型别名和推理档位，实际可用性取决于当前账号和配置。

未明确选择权限时，Bridge 先参考会话记录，再读取 Claude 的 `settings.json` 中的 `permissions.defaultMode`。没有可识别的配置时使用「需审批」。原生 `plan` 和 `dontAsk` 会显示为「默认」，保留原行为。

### Antigravity

手机新建对话预选「需审批」。已有 IDE 会话显示「默认」时，Bridge 优先交给正在运行的桌面 Hub 处理。Hub 无法逐条接收手机指定的权限，因此明确选择权限后，Bridge 会通过 ACP 继续同一会话。若无法恢复会话，请先确认 Mac 上能打开原对话，再重试。

### 发送失败时

- **模型或推理强度不可用**。检查 Mac 上的当前账号，刷新模型列表，重新选择模型和推理强度。模型目录里有该选项，并不代表账号一定有可用额度。
- **设置被拒绝**。检查草稿中的原消息，修正权限或模型后再发送。暂时断网时，待发消息会自动重试。
- **会话已创建，首条消息未确认**。检查手机或 Mac 上的原会话，确认消息确实未送达再重发，以免重复执行任务。

## 手机连接同一台 Mac

在「设置 → 环境」打开已有 Mac，通过「Routes → Add route」添加另一条线路。三种方式都使用 Mac 的配对码，可在 Routes 里调整优先级。

- **公网 HTTPS**使用这台 Mac 已有的 HTTPS 入口。只要代理目标为 Mac 的 `127.0.0.1:3773` 并支持 WebSocket 升级，Mac 侧无需额外配置。
- **私网 HTTPS**适合跨家庭网络、蜂窝网络及同一 Wi-Fi。Mac 和手机加入同一 Tailscale 私网后，用 Tailscale Serve 为该服务发布 HTTPS 地址，在 App 输入 Serve 输出的完整 HTTPS 地址（含 8443 端口）。首次使用需要在私网启用 HTTPS，并允许手机访问 Mac 的 TCP 8443。Serve 配置保存在 Tailscale 中，可用 `tailscale serve status` 检查。已有受手机信任的局域网 HTTPS 反向代理也可使用，代理目标为 Mac 的 `127.0.0.1:3773`，需支持 WebSocket 升级。
- **SSH 隧道**适合手机已有 SSH 客户端、且能通过局域网或 VPN 登录 Mac 的情况。核对 Mac 主机指纹，使用 SSH 密钥登录，将手机监听地址设为 `127.0.0.1:3773`，转发目的地设为 Mac 上的 `127.0.0.1:3773`。保持转发运行，然后在 App 选择 SSH 隧道。

配对码只交给你控制的 Mac 地址。Mac 服务始终绑定回环地址；私网 HTTPS 由 Tailscale 或你配置的代理终止 TLS。手机端的时长、消息和队列继续读取同一台 Mac。

### Mac 上的 Tailscale

已配对的 App 下次连接 Mac 时会获取该设备已启用的私网 HTTPS 路线，优先连接 Tailscale。Mac 仅发布由本机 Serve 明确指向 MobileLink、且未开启 Funnel 的地址。手动指定过的路线顺序可在环境设置中调整。手机需登录同一私网并获得访问 Mac 的 8443 端口权限。

可使用官方 Tailscale App，或在 Mac 安装 `brew install tailscale` 后自行以独立状态目录运行用户态节点，再用 `tailscale serve` 发布服务。若 Mac 已配置本地 HTTP 代理，首次启动专用节点时可传入代理参数。

## 停止、重启与卸载

```sh
# 重启桥接服务
launchctl kickstart -k gui/$(id -u)/com.mobilelink.bridge

# 查看错误日志
tail -f ~/Library/Logs/MobileLink/server.err

# 停止并移除服务和运行目录，保留配对码、队列状态与日志
bash tools/uninstall-mac.sh

# 连同状态目录和日志一起删除
bash tools/uninstall-mac.sh --purge-state
```

使用一键安装的用户可以直接运行：

```sh
curl -fsSL https://github.com/daetz-coder/MobileLink/releases/latest/download/uninstall-mac.sh | bash
```

使用桥接包时，在解压目录把上面命令中的 `tools/` 换成当前目录，即 `bash uninstall-mac.sh`。重复运行 `install-mac.sh` 升级时会自动 `bootout` / `bootstrap` 重载 LaunchAgent，并在 plist 中注入 Homebrew 与 `~/.local/bin` 的 `PATH`。

## 构建与运行

使用 Node 22.15+（推荐 Node 24）和 npm。执行 `npm run deps` 和 `npm test`。在 Mac 上运行 `bash tools/install-mac.sh`，将运行副本安装至用户 Application Support 并启动登录服务；使用桥接包时在解压目录运行 `bash install-mac.sh`。开发时可设置 PORT、PUBLIC_ORIGIN 和 `MOBILELINK_STATE` 后执行 `npm start`。PUBLIC_ORIGIN 必须与手机连接使用的来源完全一致。

### 来源

桌面队列来自本机旧项目。WebSocket 入口直接连接 Codex 桌面共享后台的私有 socket。手机端使用 T3 Code 的 WorkLog 组件、消息 Markdown 样式及适配过的时间线分隔显示，上游版本为 4c89cd59b3faef4d5a1038cbeb0329e4e142793e。

### IP 直连 HTTPS

首次连接请在「设置 → 管理环境 → ＋」选择「IP 直连 HTTPS」，输入自己的 HTTPS 地址和端口（格式示例为 `https://192.0.2.1:33080`）以及 Mac 配对码。示例地址不可用，请换成自己的服务器 IP。该 IP 需要受设备信任的 TLS 证书，证书的 IP 地址字段须与连接地址一致。应使用固定公网 IP，配置证书自动续期并在换证后重载 HTTPS 服务。

设备会保存配对地址。HTTPS 请求和 WSS 会话共用同一个 IP 和端口，断线后重试原地址。公开版不内置私人线路。若服务器通过隧道转发至 Mac，仍需保持隧道在线，Mac Bridge 继续只监听本机回环地址。

如果原来配对的是域名，请先打开原环境的「添加线路」，填入同一台 Mac 的 IP 地址和配对码。确认 IP 线路显示「使用中」后，在「编辑」里只移除旧域名，保留环境和会话。已经使用 IP 的设备可以覆盖安装。

### iPhone 和 iPad

需要 iOS 18 或 iPadOS 18 及以上系统。在 Mac 上使用 Xcode 按[移动端构建指南](../upstream/t3code/apps/mobile/README.md)从源码签名安装。个人团队签名不支持远程推送和系统分享扩展。覆盖升级时沿用原来的 Apple 团队和 Bundle ID，可保留配对。

首次连接时，打开「设置 → 管理环境 → 添加环境」。选择「IP 直连 HTTPS」后，将完整的 HTTPS 配对链接粘贴到「地址」栏，确认主机地址与自己的 Mac 中继一致，再点「连接」。也可分别填写地址和配对码。直接打开外部链接不会自动配对。请勿将带配对码的链接用于公开截图。

iPad 横屏或窗口足够宽时，左侧选择项目和会话，右侧查看消息与代码。iPhone 在列表与对话之间切换。

### Android 测试版

MobileLink 的 Android 包名为 `io.github.daetzcoder.mobilelink`。维护者在仓库根目录运行 `MOBILELINK_BUMP_VERSION_CODE=1 npm run distribution` 生成桥接包、APK、`SHA256SUMS` 和源码归档，再把 `output/` 下的文件上传到 GitHub Releases。Android 产物内含 APK 和 `SHA256SUMS`；APK 包含应用本身的 JavaScript，安装后可直接打开并配对 Mac。该构建面向 ARM64 手机，采用 Expo 模板的测试签名，未上架应用商店。

### Android 本机构建与调试

本机构建固定使用 `~/.local/share/mobilecodex/jdk-17`（目录名沿用旧名，仅是本机构建缓存；或使用显式设置的 `JAVA_HOME`）。不要为单次构建把 JDK 下载或解压到 `/private/tmp`、`/tmp` 等临时目录：不同 JDK 路径会让 Gradle 另起 daemon，旧 daemon 会滞留数小时并占用内存。

```sh
npm run android:debug    # 日常迭代：增量构建，约 40 秒
npm run distribution     # 出包或 USB 真机验证时构建 Release
npm run android:stop     # 本批构建结束后回收后台 Gradle daemon
```

Debug 包不内嵌 JavaScript，真机调试前先做端口反向并启动 Metro：

```sh
adb devices -l             # 确认 USB 真机已授权且状态为 device
adb -s "$ANDROID_SERIAL" reverse tcp:8081 tcp:8081  # ANDROID_SERIAL 设为该设备的序列号
(cd upstream/t3code/apps/mobile && NODE_OPTIONS=--max-old-space-size=2048 pnpm exec expo start --dev-client --scheme mobilelink-dev)
```

只改 JS 时靠 Metro 热更新；改原生代码才需要重新 `npm run android:debug`。Debug 与 Release 使用同一应用 ID，调试包会覆盖手机上已装的 Release 包。

安装依赖和 Android 构建共用 [`tools/build-resources.sh`](../tools/build-resources.sh) 的上限。16 GB 内存的机器默认：Gradle 2 个 worker、JVM 内按 2 个 CPU 计算、Gradle 堆 2.5 GB（Release 3 GB）、Kotlin daemon 1.5 GB、Node / Metro 2 GB、Metro 2 个 worker、CMake/Ninja 2 个任务、pnpm 安装 2 个子进程。CPU 峰值大致控制在 50%–70%，内存峰值不超过约 6–8 GB，不会再占满整台机器。daemon 空闲 15 分钟回收。

需要更低的占用（例如同时开会话或录屏）时，可以进一步降到单线程：

```sh
MOBILELINK_GRADLE_WORKERS=1 MOBILELINK_NINJA_JOBS=1 \
MOBILELINK_GRADLE_HEAP_MB=2048 MOBILELINK_KOTLIN_HEAP_MB=1024 \
MOBILELINK_NODE_HEAP_MB=1536 npm run distribution
```

其他可调项：`MOBILELINK_METRO_WORKERS`、`MOBILELINK_PNPM_CHILD_CONCURRENCY`、`MOBILELINK_PNPM_NETWORK_CONCURRENCY`。`MOBILELINK_NINJA_JOBS=0` 会关闭 Ninja 包装器（恢复按 CPU 核数并发）。macOS 没有给单个进程设置硬性 CPU 百分比的系统开关，这里的上限通过并发数、JVM 堆和 `-XX:ActiveProcessorCount` 实现；首次 clean 构建仍会因 C++ 编译明显变慢，但不会打满所有核心。

### 用量统计

手机的「设置 → 用量统计」显示这台 Mac 上 Codex、Claude Code 和 Antigravity 记录的 Token。合计包括未缓存输入、输出、缓存读取和缓存写入，重复读取的缓存也计入总数，不能直接作为费用估算。Gemini Desktop 目前仅提供账号额度。

点击「显示精确值」可查看完整数字，点击「显示简写」可切回紧凑显示。日期范围只影响历史 Token 统计。下方的账号额度显示剩余百分比和最近一次成功读取的时间。下拉刷新会同时请求历史和各引擎额度，也可以单独点击某个引擎旁的「刷新」。页面在前台时定期检查额度，失败后短暂重试，连续失败会降低频率。读取失败时保留上次的额度和时间并标明失败。

### 发送状态与离线提示

从 2.6.5 起，Mac Bridge 会在状态目录的 `turn-receipts` 保存 Codex 发送回执，不保存指令正文。已确认的回执保留约七天，尚未确认的记录继续保留以防误重发。如果看到交付未确认，请先检查 Mac 和原对话。确认原指令没有执行后再作为新消息发送。

首页显示离线时间时，列表来自缓存。搜索超过 200 个字符会提示只搜索开头，部分对话读取失败时请稍后重试。任务结果里的退出码属于记录到的命令，复合命令请核对原始输出。Git 汇总每次最多额外统计 64 个不超过 256 KiB 的未跟踪文本文件。

### 锁屏任务通知

移除配对时，支持推送的 App 会先请求 Mac 停止给当前设备发送通知。如果 Mac 不在线，建议取消操作并在恢复连接后重试。选择仅从本机移除时，Mac 上的注册可能仍有效。若需撤销全部设备的推送注册，请先停止 Bridge，备份并移走状态目录中的 `task-push.json`，再启动 Bridge。仍保留配对且允许通知的设备会在下次打开时重新注册。

[Gemini Desktop](gemini-desktop.md) 的可选 Chrome 扩展支持在 Mac 锁屏时向已核对的原对话续发纯文本。没有启用扩展或无法核对时，尚未提交的消息将排队等待解锁。手机锁屏后的后台同步和任务通知分别由下列设置控制。

Android 的「设置 → 通用 → 后台同步」默认关闭。打开后，App 在前台检测到已配对 Mac 有运行中的任务时，会启动静音的同步服务。切到其他 App 或锁屏后，服务继续接收这些对话的更新并写入本地缓存。最后一项任务结束并完成缓存写入后，服务会退出；关闭开关也可停止同步。通知仅显示同步状态，锁屏隐藏。断网、系统停止服务或强制关闭 App 后，重新打开会通过原有连接补齐。大于缓存上限的对话仍需联网加载。

兼容的 iOS 和 Android 安装包可接收 Mac 发出的审批、提问和失败推送。打开会话的工作区并点击「关注任务」，可额外接收这条会话的后续完成通知。锁屏通知仅显示事件类型，点开后由已配对的 App 加载详情。Mac 与对应引擎需在线。

构建支持推送的 App 时，设置 `MOBILELINK_EXPO_PROJECT_ID`。在同一 Expo 项目配置 Android FCM v1 和 iOS APNs。Android 构建还需通过 `T3CODE_ANDROID_GOOGLE_SERVICES_FILE` 指向对应包名的 Firebase 配置文件，iOS 构建需要启用推送的签名配置。启用 Expo 推送访问令牌，将令牌存为 Mac 状态目录下的 `expo-push-access-token`（默认 `~/.mobilelink/expo-push-access-token`，权限 `0600`；旧目录 `~/.mobilecodex` 仍兼容）后重启桥接。也可在服务进程中设置 `MOBILELINK_EXPO_PUSH_ACCESS_TOKEN`。App 打开并允许系统通知后会登记此设备。
